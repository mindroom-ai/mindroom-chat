"""Regression tests for the static server."""

import io
import os
import runpy
import sys
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, redirect_stderr
from http.client import HTTPConnection
from unittest import mock


class ServeTest(unittest.TestCase):
    def test_wildcard_bind_does_not_call_getfqdn(self):
        def check_bound(server):
            with server:
                self.assertEqual(server.socket.getsockname(), ("0.0.0.0", server.server_port))
                self.assertEqual(server.server_name, "0.0.0.0")
                self.assertGreater(server.server_port, 0)

        with (
            mock.patch.object(sys, "argv", ["scripts/serve.py", "0"]),
            mock.patch.object(sys, "path", ["scripts", *sys.path]),
            mock.patch("socket.getfqdn", side_effect=AssertionError("startup called getfqdn")),
            mock.patch("http.server.HTTPServer.serve_forever", autospec=True, side_effect=check_bound) as serve_forever,
        ):
            runpy.run_path("scripts/serve.py", run_name="__main__")
        serve_forever.assert_called_once()

    def test_access_log_omits_login_token(self):
        with (
            mock.patch.object(sys, "argv", ["scripts/serve.py"]),
            mock.patch.object(sys, "path", ["scripts", *sys.path]),
            mock.patch.dict(os.environ, {"APP_BASE_PATH": "/"}),
        ):
            module = runpy.run_path("scripts/serve.py")
        path = "/login/matrix.example/"
        target = f"{path}?loginToken=MARKER"
        stderr = io.StringIO()
        with (
            redirect_stderr(stderr),
            module["StaticHTTPServer"](
                ("127.0.0.1", 0), module["SPAHandler"]
            ) as server,
            ThreadPoolExecutor(max_workers=1) as executor,
        ):
            server.timeout = 3
            handled = executor.submit(server.handle_request)
            with closing(
                HTTPConnection("127.0.0.1", server.server_port, timeout=3)
            ) as client:
                client.request(
                    "GET", target, headers={"Referer": f"https://chat.example{target}"}
                )
                response = client.getresponse()
                self.assertEqual(response.status, 200)
                response.read()
            handled.result()
        self.assertNotIn("MARKER", stderr.getvalue())
        self.assertIn(f'"GET {path}" 200', stderr.getvalue())
