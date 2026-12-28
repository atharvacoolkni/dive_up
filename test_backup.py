import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import Mock, patch

import telegram_drive_backup as app


class BackupTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        config = patch.multiple(app, PRIVATE=root, CACHE=root / "cache")
        config.start()
        self.addCleanup(config.stop)
        self.db = app.open_db()
        self.addCleanup(self.db.close)
        self.drive = Mock(scope="test", remote="test:")
        self.chat = NS(id=1, title="Example", entity=object())
        self.saved = {}

        def upload(local, path):
            self.saved[path] = local.read_bytes()

        self.drive.upload.side_effect = upload

    async def iter_messages(self, *args, **kwargs):
        for i in range(1, 503):
            yield NS(id=i, date=datetime.now(timezone.utc), sender_id=2,
                     reply_to_msg_id=None, message="hello", media=None, noforwards=i == 2)

    async def scan(self):
        return await app.scan(self, self.drive, self.chat, "test:Example", self.db)

    async def test_resume_and_protection(self):
        await self.scan()
        await self.scan()
        self.assertEqual(self.drive.upload.call_count, 2)
        ids = [json.loads(line)["id"] for data in self.saved.values() for line in data.splitlines()]
        self.assertEqual(ids, [i for i in range(1, 503) if i != 2])

    async def test_failed_upload(self):
        self.drive.upload.side_effect = OSError("offline")
        with self.assertRaises(OSError):
            await self.scan()
        self.assertIsNone(self.db.execute("SELECT * FROM transcripts").fetchone())

    def test_folder(self):
        self.assertEqual(app.parse_drive_link("https://drive.google.com/drive/folders/abc?resourcekey=k"), ("abc", "k"))
        with self.assertRaises(ValueError):
            app.parse_drive_link("https://drive.google.com.example.org/folders/abc")

    def test_hidden_link(self):
        msg = NS(id=1, message="read", entities=[NS(url="https://example.org")])
        self.assertIn(b"https://example.org", app.link_attachment(msg)[1])

    def test_paths(self):
        self.assertEqual(app.remote_component("../x\\y", "file"), "_x_y")
        self.assertEqual(app.drive_join("drive:Title:", "a"), "drive:Title:/a")

    def test_checksum_mismatch(self):
        drive = app.Drive("test:", "abc", None)
        local = app.PRIVATE / "test.bin"
        local.write_bytes(b"x")
        drive.run = Mock(return_value=json.dumps({"Size": 1, "Hashes": {"MD5": "wrong"}}))
        with self.assertRaisesRegex(RuntimeError, "mismatch"):
            drive.upload(local, "test:file")
        self.assertTrue(local.exists())

    def test_lock(self):
        with app.single_instance():
            with self.assertRaises(RuntimeError):
                with app.single_instance():
                    self.fail("second lock acquired")
