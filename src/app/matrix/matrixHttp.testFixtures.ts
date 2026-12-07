// Cross-repo fixtures from Frozen Wire Contract v1, section 8. Keep their values verbatim.
import type { EncryptedHttpBody } from './matrixHttpEncoding';

export const P1_DIRECT = {
  api_origin: 'https://mindroom.example.org',
  computer: true,
  role: 'Helper',
  matrix_http: {
    v: 1,
    device_id: 'DEV1234567',
  },
};
export const P1_MATRIX = {
  role: 'Helper',
  matrix_http: {
    v: 1,
    device_id: 'DEV1234567',
  },
};
export const P2_REQUEST = {
  v: 1,
  request_id: 'hello-room-1',
  scope: 'room',
  room_id: '!room1:example.org',
};
export const P2_RESPONSE = {
  v: 1,
  request_id: 'hello-room-1',
  epoch: 'ep_0123456789abcdef0123456789abcdef',
  server_time_ms: 1765123500000,
  capabilities: {
    http: true,
    mxc: true,
    max_inline_bytes: 24576,
    max_envelope_json_bytes: 40960,
    max_mxc_bytes: 8388608,
    max_timeout_ms: 75000,
  } as const,
};
export const P3_REQUEST = {
  v: 1,
  request_id: 'hello-agent-1',
  scope: 'agent',
  room_id: '!room1:example.org',
};
export const P4_REQUEST = {
  v: 1,
  request_id: 'req-get-1',
  method: 'GET',
  path: '/api/rooms/%21room1%3Aexample.org/agents/%40mindroom_code%3Aexample.org/profile',
  query: 'include=tools',
  headers: {
    accept: 'application/json',
  },
  timeout_ms: 30000,
};
export const P4_RESPONSE = {
  v: 1,
  request_id: 'req-get-1',
  epoch: 'ep_0123456789abcdef0123456789abcdef',
  status: 200,
  headers: {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  },
  body_b64: 'eyJuYW1lIjoiY29kZSJ9',
};
export const P5_REQUEST = {
  v: 1,
  request_id: 'req-post-1',
  method: 'POST',
  path: '/api/composer/v1/rewrite',
  query: '',
  headers: {
    'content-type': 'application/json',
    accept: 'application/json',
  },
  epoch: 'ep_0123456789abcdef0123456789abcdef',
  expires_at_ms: 1765123570000,
  timeout_ms: 70000,
  body_b64: 'eyJtb2RlIjoiZml4IiwidGFyZ2V0X3RleHQiOiJoZWxsbyJ9',
};
export const P6_MXC = {
  v: 'v2',
  url: 'mxc://example.org/TestVectorMedia01',
  key: {
    kty: 'oct',
    key_ops: ['encrypt', 'decrypt'],
    alg: 'A256CTR',
    k: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8',
    ext: true,
  },
  iv: 'ECEyQ1RldocAAAAAAAAAAA',
  hashes: {
    sha256: 'DZ1Ayc/qhEUE1ZFm38bOl5wHAbTpFRdw3rYjjDb9vGw',
  },
  mimetype: 'application/octet-stream',
  size: 48,
} satisfies EncryptedHttpBody;
export const P7_NULL = {
  v: 1,
  request_id: 'req-del-1',
  epoch: 'ep_0123456789abcdef0123456789abcdef',
  status: 204,
  headers: {
    'cache-control': 'no-store',
  },
};
export const P7_LOCATION = {
  v: 1,
  request_id: 'req-redir-1',
  epoch: 'ep_0123456789abcdef0123456789abcdef',
  status: 302,
  headers: {
    'cache-control': 'no-store',
    location: '/api/rooms/%21room1%3Aexample.org/triggers',
  },
};
export const P6_PLAINTEXT = 'eyJoZWxsbyI6Im1hdHJpeC1teGMtdjIiLCJieXRlcyI6NDh9CkFBQUFBQUFBQUFB';
export const P6_CIPHERTEXT = 'xqbl4tHBxfSMmkRyhjXaPtII591a+3fXUEfyVLYPMg3DKQuulk0yVl/dkDgRBmTa';
