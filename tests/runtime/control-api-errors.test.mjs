import test from 'node:test';
import assert from 'node:assert/strict';
import { requestLogClearFailure } from '../../apps/desktop/electron/control-api-errors.cjs';

test('request-log clear errors map known storage codes to useful messages without echoing server data', () => {
  assert.match(requestLogClearFailure(503, 'storage_busy').message, /文件.*占用/);
  assert.match(requestLogClearFailure(500, 'storage_unwritable').message, /磁盘可写/);
  assert.match(requestLogClearFailure(507, 'storage_full').message, /磁盘空间不足/);
  const unknown = requestLogClearFailure(500, 'C:\\private\\config.json').message;
  assert.match(unknown, /HTTP 500/);
  assert.doesNotMatch(unknown, /private|config\.json/);
});
