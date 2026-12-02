import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { PassThrough } from 'node:stream';

import { BambuCameraAccessory } from '../dist/cameraAccessory.js';
import { BambuPlatform } from '../dist/platform.js';

function createCamera(t, native = false) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = t.mock.fn();
  child.stdio = [null, child.stdout, child.stderr, new EventEmitter()];
  const spawn = t.mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });

  const camera = Object.assign(Object.create(BambuCameraAccessory.prototype), {
    context: { printerId: 'test-printer' },
    relayPort: 20827,
    snapshotTmpPath: '/tmp/bambu-test-snapshot.jpg',
    pendingSessions: new Map(),
    ongoingSessions: new Map(),
    stoppingSessions: new Set(),
    returnSockets: new Map(),
    snapshotProcesses: new Set(),
    recordingConsumers: new Map(),
    prebufferFragments: [],
    nativeSource: native ? { attach: t.mock.fn(() => t.mock.fn()), dispose: t.mock.fn() } : undefined,
    platform: {
      log: { info() {}, debug() {} },
      getCameraStreamUrl: () => 'rtsps://192.0.2.1/stream',
      getFfmpegPath: () => 'ffmpeg',
      getCameraVideoCodec: () => 'h264_videotoolbox',
      api: {
        hap: {
          H264Profile: { BASELINE: 0, MAIN: 1, HIGH: 2 },
          H264Level: { LEVEL3_1: 0, LEVEL3_2: 1, LEVEL4_0: 2 },
          SRTPCryptoSuites: { AES_CM_128_HMAC_SHA1_80: 0 },
          StreamRequestTypes: { START: 'start' },
        },
      },
    },
    recordingConfig: {
      videoCodec: {
        resolution: [1280, 720, 15],
        parameters: { bitRate: 1500, iFrameInterval: 4000, profile: 0, level: 2 },
      },
      mediaContainerConfiguration: { fragmentLength: 4000 },
    },
  });
  return { camera, spawn, child };
}

for (const [hasHksv, hasMotion] of [[false, true], [true, false], [true, true]]) {
  test(`native P1 input feeds unified FFmpeg with HKSV=${hasHksv}, motion=${hasMotion}`, t => {
    const { camera, spawn, child } = createCamera(t, true);
    camera.startUnifiedPipeline(hasHksv, hasMotion);
    const [, args, options] = spawn.mock.calls[0].arguments;
    assert.equal(args[args.indexOf('-i') + 1], 'pipe:0');
    assert.equal(args.includes('-rtsp_transport'), false);
    assert.equal(options.stdio[0], 'pipe');
    assert.equal(camera.nativeSource.attach.mock.calls[0].arguments[0], child.stdin);
    const release = camera.nativeSource.attach.mock.calls[0].result;
    child.emit('close', 0, 'SIGTERM');
    assert.equal(release.mock.callCount(), 1);
  });
}

test('native snapshots use shared JPEG input even when a unified pipeline is running', t => {
  const { camera, spawn, child } = createCamera(t, true);
  camera.unifiedProcess = new EventEmitter();
  const callback = t.mock.fn();
  camera.handleSnapshotRequest({ width: 640, height: 360 }, callback);
  const args = spawn.mock.calls[0].arguments[1];
  assert.equal(args[args.indexOf('-i') + 1], 'pipe:0');
  child.stdout.emit('data', Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  child.emit('close', 0);
  assert.equal(callback.mock.callCount(), 1);
  assert.equal(callback.mock.calls[0].arguments[0], undefined);
  assert.equal(camera.snapshotProcesses.size, 0);
  assert.equal(camera.nativeSource.attach.mock.calls[0].result.mock.callCount(), 1);
});

test('snapshot spawn errors complete the callback once even when close also fires', t => {
  const { camera, child } = createCamera(t, true);
  camera.platform.log.error = t.mock.fn();
  const callback = t.mock.fn();
  camera.handleSnapshotRequest({ width: 640, height: 360 }, callback);
  const error = new Error('spawn failed');
  child.emit('error', error);
  child.emit('close', -2);
  assert.equal(callback.mock.callCount(), 1);
  assert.equal(callback.mock.calls[0].arguments[0], error);
});

test('an old unified process closing cannot overwrite its replacement', t => {
  const { camera, child } = createCamera(t, true);
  camera.startUnifiedPipeline(false, true);
  const replacement = new EventEmitter();
  camera.unifiedProcess = replacement;
  child.emit('close', 0);
  assert.equal(camera.unifiedProcess, replacement);
});

function assertSoftwareEncoding(args, presets) {
  assert.equal(args.includes('-realtime'), false);
  assert.equal(args.includes('h264_videotoolbox'), false);
  assert.deepEqual(args.flatMap((arg, i) => arg === '-codec:v' ? [args[i + 1]] : []), presets.map(() => 'libx264'));
  assert.deepEqual(args.flatMap((arg, i) => arg === '-preset' ? [args[i + 1]] : []), presets);
}

for (const [hasHksv, hasMotion] of [[false, true], [true, false], [true, true]]) {
  test(`unified pipeline uses software encoding with HKSV=${hasHksv}, motion=${hasMotion}`, (t) => {
    const { camera, spawn } = createCamera(t);
    camera.startUnifiedPipeline(hasHksv, hasMotion);

    assert.equal(spawn.mock.callCount(), 1);
    assertSoftwareEncoding(spawn.mock.calls[0].arguments[1], hasHksv ? ['veryfast', 'ultrafast'] : ['ultrafast']);
  });
}

for (const [native, relay] of [[false, false], [false, true], [true, false], [true, true]]) {
  test(`live stream uses software encoding via ${relay ? 'relay' : 'direct input'}, native=${native}`, (t) => {
    const { camera, spawn } = createCamera(t, native);
    if (relay) {
      camera.unifiedProcess = new EventEmitter();
    }
    camera.pendingSessions.set('session', {
      videoSSRC: 1,
      videoCryptoSuite: 0,
      targetAddress: '192.0.2.2',
      targetVideoPort: 5000,
      videoKey: Buffer.alloc(16),
      videoSalt: Buffer.alloc(14),
    });
    const callback = t.mock.fn();
    camera.handleStreamRequest({
      sessionID: 'session',
      type: 'start',
      video: { width: 1280, height: 720, fps: 15, max_bit_rate: 1500, mtu: 1316, profile: 0, level: 2, pt: 99 },
    }, callback);

    assert.equal(callback.mock.callCount(), 1);
    assert.deepEqual(callback.mock.calls[0].arguments, []);
    assert.equal(spawn.mock.callCount(), 1);
    assertSoftwareEncoding(spawn.mock.calls[0].arguments[1], ['ultrafast']);
    if (native) {
      assert.equal(camera.nativeSource.attach.mock.callCount(), 1);
      const args = spawn.mock.calls[0].arguments[1];
      assert.equal(args[args.indexOf('-i') + 1], 'pipe:0');
    }
  });
}

for (const legacy of [false, true]) {
  test(`ignores saved VideoToolbox setting in ${legacy ? 'legacy' : 'multi-printer'} configuration with one warning`, () => {
    const warnings = [];
    const printer = {
      name: 'Test Printer',
      ipAddress: '192.0.2.1',
      serialNumber: 'test-printer',
      lanAccessCode: 'test-code',
      cameraVideoCodec: 'h264_videotoolbox',
    };
    const platform = Object.assign(Object.create(BambuPlatform.prototype), {
      configTyped: legacy ? printer : { printers: [printer] },
      printers: new Map(),
      log: { info() {}, warn: (message) => warnings.push(message) },
    });
    platform.initializePrinters();

    assert.equal(platform.printers.get('test-printer').config.cameraVideoCodec, undefined);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /ignoring unsupported legacy cameraVideoCodec setting.*libx264/);
    assert.equal(printer.cameraVideoCodec, 'h264_videotoolbox');
  });
}

test('accepts existing software encoder settings without a warning', () => {
  const warn = [];
  const platform = Object.assign(Object.create(BambuPlatform.prototype), {
    configTyped: {
      printers: [{
        ipAddress: '192.0.2.1',
        serialNumber: 'test-printer',
        lanAccessCode: 'test-code',
        cameraVideoCodec: 'libx264',
      }],
    },
    printers: new Map(),
    log: { warn: (message) => warn.push(message) },
  });

  platform.initializePrinters();
  assert.equal(platform.printers.size, 1);
  assert.equal(warn.length, 0);
});

for (const model of ['P1S', 'P1P', 'X1 Carbon']) {
  for (const override of [undefined, 'rtsp://192.0.2.2:8554/printer']) {
    test(`${model} selects ${override ? 'custom RTSP' : 'its native/default camera'} input`, () => {
      const platform = Object.assign(Object.create(BambuPlatform.prototype), {
        printers: new Map([['printer', { config: {
          model, ipAddress: '192.0.2.1', lanAccessCode: 'testcode', cameraRtspUrl: override,
        } }]]),
      });
      if (!override && model.startsWith('P1')) {
        assert.deepEqual(platform.getNativeCameraConfig('printer'), {
          host: '192.0.2.1', accessCode: 'testcode', rejectUnauthorized: false,
        });
        assert.equal(platform.getCameraStreamUrl('printer'), undefined);
      } else {
        assert.equal(platform.getNativeCameraConfig('printer'), undefined);
        assert.equal(platform.getCameraStreamUrl('printer'), override ?? 'rtsps://bblp:testcode@192.0.2.1:322/streaming/live/1');
      }
    });
  }
}
