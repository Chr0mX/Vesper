import test from 'node:test';
import assert from 'node:assert/strict';
import { adHocProfileRequest, distributionCertificateRequest, DevServicesError, parseRestProfile } from '../src/apple/devservices.js';

test('distribution certificate request carries the CSR and the distribution type', () => {
  const body = distributionCertificateRequest('-----BEGIN CERTIFICATE REQUEST-----\nAAAA\n-----END CERTIFICATE REQUEST-----');
  assert.deepEqual(body, {
    data: { type: 'certificates', attributes: { csrContent: '-----BEGIN CERTIFICATE REQUEST-----\nAAAA\n-----END CERTIFICATE REQUEST-----', certificateType: 'IOS_DISTRIBUTION' } },
  });
});

test('Ad Hoc profile request names the bundle ID, certificates and devices', () => {
  const body = adHocProfileRequest({ name: 'Vesper AdHoc com.example.app', bundleIdResourceId: 'B1', certificateIds: ['C1', 'C2'], deviceIds: ['D1', 'D2', 'D3'] }) as {
    data: { type: string; attributes: Record<string, string>; relationships: Record<string, { data: unknown }> };
  };
  assert.equal(body.data.type, 'profiles');
  assert.equal(body.data.attributes.profileType, 'IOS_APP_ADHOC');
  assert.deepEqual(body.data.relationships.bundleId.data, { type: 'bundleIds', id: 'B1' });
  assert.deepEqual(body.data.relationships.certificates.data, [{ type: 'certificates', id: 'C1' }, { type: 'certificates', id: 'C2' }]);
  assert.equal((body.data.relationships.devices.data as unknown[]).length, 3);
});

test('Ad Hoc profile request refuses to build an empty profile', () => {
  assert.throws(() => adHocProfileRequest({ name: 'x', bundleIdResourceId: 'B', certificateIds: [], deviceIds: ['D'] }), DevServicesError);
  assert.throws(() => adHocProfileRequest({ name: 'x', bundleIdResourceId: 'B', certificateIds: ['C'], deviceIds: [] }), DevServicesError);
});

test('parseRestProfile decodes the profile content and rejects missing or empty content', () => {
  const content = Buffer.from('profile-bytes');
  const ok = parseRestProfile({ data: { id: 'P1', attributes: { name: 'n', profileContent: content.toString('base64') } } });
  assert.equal(ok.id, 'P1');
  assert.deepEqual(ok.data, content);
  assert.throws(() => parseRestProfile({ data: { id: 'P1', attributes: {} } }), DevServicesError);
  assert.throws(() => parseRestProfile({ data: { id: 'P1', attributes: { profileContent: '' } } }), DevServicesError);
  assert.throws(() => parseRestProfile({}), DevServicesError);
});
