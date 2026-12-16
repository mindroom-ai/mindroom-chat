"""Regression test for the static server's wildcard bind."""

import runpy
import sys
import unittest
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
