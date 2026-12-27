"""Run with: python3 -m unittest discover -s test"""
import asyncio
import importlib.util
import pathlib
import unittest

spec = importlib.util.spec_from_file_location("poll", pathlib.Path(__file__).parents[1] / "tools" / "airsafe_poll.py")
poll = importlib.util.module_from_spec(spec)
spec.loader.exec_module(poll)


class Protocol(unittest.TestCase):
    def test_frames(self):
        self.assertEqual(poll.build_frame("get_config", None, False), "STX|get_config|0||XTS")
        self.assertEqual(poll.build_frame("set_live", {"live": True}, False), 'STX|set_live|13|{"live":true}|XTS')
        self.assertEqual(poll.build_frame("get_live", None, True), "STX|" + poll.xor("get_live|0|") + "|XTS")

    def test_roundtrip(self):
        body = '{"timestamp":"t","measures":[{"sensor":"pm2_5","value":"7.5"}]}'
        raw = "STX|" + poll.xor(f"get_live|{len(body)}|{body}") + "|XTS"
        r = poll.parse_frame(raw, True)
        self.assertEqual(r["command"], "get_live")
        self.assertEqual(poll.parse_live(r["json"]), {"pm2_5": 7.5})

    def test_rejection_not_decrypted(self):
        r = poll.parse_frame(poll.REJECTIONS[0], True)
        self.assertEqual(r["json"]["code"], "Invalid Packet")

    def test_restart(self):
        class Client:
            is_connected = True

        def sensor(code):
            s = poll.AirSafe()
            s.client = Client()
            sent = []

            async def send(command, body=None):
                sent.append((command, body))
                s.client.is_connected = False
                return {"json": {"code": code}}

            s.send = send
            return s, sent

        s, sent = sensor("Cfg Ok")
        asyncio.run(s.restart())
        self.assertEqual(sent, [("set_config", {"volume": 0})])
        s, _ = sensor("WiFi Parameters Error")
        with self.assertRaises(RuntimeError):
            asyncio.run(s.restart())


if __name__ == "__main__":
    unittest.main()
