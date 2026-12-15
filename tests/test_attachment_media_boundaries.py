"""Media policy, exact WebDAV range semantics and stream integrity at the cutoff."""
import hashlib
import unittest
from unittest.mock import patch

import httpx

from tests import test_attachment_storage_api as fixtures
from tests.test_remote_attachments import SOURCE
from vault_rag.remote_webdav import RemoteStorageError


MIB = 1024 ** 2
LIMIT = 64 * MIB


class MediaBoundaryTests(unittest.TestCase):
    setUp = fixtures.AttachmentStorageApiTests.setUp
    request = fixtures.AttachmentStorageApiTests.request
    configure = fixtures.AttachmentStorageApiTests.configure
    settings = fixtures.AttachmentStorageApiTests.settings

    def seed(self, size, cache=LIMIT):
        self.configure()
        root = str(self.root)
        self.remote.save(root, {**self.remote._settings(root), 'cache_max_bytes': cache})
        path = 'Incoming/clip.mp4'
        self.dav.files[path] = (bytes(range(256)) * (size // 256 + 1))[:size]
        self.assertTrue(self.remote.scan(root, SOURCE)['ok'])
        return {'root': root, 'path': self.remote.list(root)['items'][0]['path']}

    def test_materialize_below_and_at_64_mib_not_above_or_over_cache_limit(self):
        for size, cache in ((LIMIT - 1, LIMIT), (LIMIT, LIMIT), (LIMIT + 1, LIMIT), (3 * MIB, 2 * MIB)):
            with self.subTest(size=size, cache=cache):
                params = self.seed(size, cache)
                requests = []

                def recording(request):
                    if request.method == 'GET':
                        requests.append(request.headers.get('range'))
                    return self.dav(request)

                self.remote.transports[SOURCE] = httpx.MockTransport(recording)
                start, end = size - 103, size - 1
                response = self.client.get('/api/media', params=params, headers={'Range': 'bytes=-103'})
                self.assertEqual(response.status_code, 206)
                self.assertEqual(response.content, self.dav.files['Incoming/clip.mp4'][start:])
                self.assertEqual(response.headers['content-range'], f'bytes {start}-{end}/{size}')
                whole = size <= min(LIMIT, cache)
                self.assertEqual(requests, [None] if whole else [f'bytes={start}-{end}'])
                self.assertEqual(self.settings()['cache']['used_bytes'], size if whole else 103)
                self.remote.clear_cache(str(self.root))
                self.assertEqual(self.settings()['cache']['used_bytes'], 0)
                self.remote.transports[SOURCE] = self.transport
                self.dav.files.clear()

    def test_two_exact_chunks_and_invalid_or_ignored_range(self):
        params = self.seed(LIMIT + 1)
        headers = {'Range': 'bytes=19-' + str(8 * MIB + 51)}
        requests = []

        def recording(request):
            if request.method == 'GET':
                requests.append(request.headers['range'])
            return self.dav(request)

        self.remote.transports[SOURCE] = httpx.MockTransport(recording)
        with patch.object(self.remote, 'materialize', side_effect=AssertionError('Unexpected full read')):
            response = self.client.get('/api/media', params=params, headers=headers)
            self.assertEqual(response.status_code, 206)
            self.assertEqual(response.content, self.dav.files['Incoming/clip.mp4'][19:8 * MIB + 52])
            self.assertEqual(requests, [f'bytes=19-{8 * MIB + 18}', f'bytes={8 * MIB + 19}-{8 * MIB + 51}'])
            invalid = self.client.get('/api/media', params=params, headers={'Range': f'bytes={LIMIT + 1}-'})
            self.assertEqual(invalid.status_code, 416)
            self.assertEqual(invalid.headers['content-range'], f'bytes */{LIMIT + 1}')
            self.assertEqual(len(requests), 2)
        self.remote.clear_cache(str(self.root))
        for fault in ('wrong-range', 'ignored', 'short', 'precondition'):
            with self.subTest(fault=fault):
                def broken(request):
                    if request.method != 'GET':
                        return self.dav(request)
                    if fault == 'ignored':
                        return httpx.Response(200, content=b'proxy ignored Range')
                    if fault == 'precondition':
                        return httpx.Response(412)
                    result = self.dav(request)
                    if fault == 'wrong-range':
                        result.headers['content-range'] = 'bytes 0-1/2'
                        return result
                    return httpx.Response(206, headers=result.headers, content=result.content[:-1])

                self.remote.transports[SOURCE] = httpx.MockTransport(broken)
                result = self.client.get('/api/media', params=params, headers={'Range': 'bytes=0-11'})
                self.assertEqual(result.status_code, 409)
                self.assertEqual(self.settings()['cache']['used_bytes'], 0)

    def test_weak_etag_never_sent_as_if_match_and_change_after_range_is_rejected(self):
        self.seed(2048)
        path = 'Incoming/clip.mp4'
        headers = []
        version = ['W/"v1"']
        change_on_read = False

        def weak(request):
            result = self.dav(request)
            result.headers['etag'] = version[0]
            if request.method == 'GET':
                headers.append((request.headers.get('if-match'), request.headers.get('if-unmodified-since')))
                if change_on_read:
                    version[0] = 'W/"v2"'
            return result

        self.remote.transports[SOURCE] = httpx.MockTransport(weak)
        provider = self.remote._provider(SOURCE)
        expected = self.dav.files[path]
        self.assertEqual(provider.read_range(path, 3, 6)[0], expected[3:7])
        self.assertEqual(provider.checksum(path)['sha256'], hashlib.sha256(expected).hexdigest())
        local = self.home / 'copied'
        provider.download(path, local)
        self.assertEqual(local.read_bytes(), expected)
        self.assertEqual(headers, [(None, 'Wed, 21 Oct 2026 00:00:00 GMT')] * 3)
        change_on_read = True
        with self.assertRaises(RemoteStorageError) as caught:
            provider.read_range(path, 3, 6)
        self.assertEqual(caught.exception.code, 'remote_version_changed')

    def test_failed_download_leaves_no_partial_or_adopted_cache(self):
        params = self.seed(2048)
        class Interrupted(httpx.SyncByteStream):
            def __iter__(self):
                yield b'not complete'
                raise httpx.ReadError('synthetic disconnect')

        def offline(request):
            actual = self.dav(request)
            if request.method == 'GET':
                return httpx.Response(200, headers=actual.headers, stream=Interrupted())
            return actual

        self.remote.transports[SOURCE] = httpx.MockTransport(offline)
        self.assertEqual(self.client.get('/api/media', params=params).status_code, 503)
        self.assertEqual(self.settings()['cache']['used_bytes'], 0)
        self.assertEqual(list(self.home.rglob('*.partial')), [])
        self.assertFalse((self.root / params['path']).exists())
