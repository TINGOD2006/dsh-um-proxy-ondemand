"""The Python helpers must fall back to the bundled setup script like resolveScript()."""
import tempfile
import unittest
from pathlib import Path

from scripts_stability import ROOT, load, renew

resolver = load("um_setup_script")
visible = load("um-visible-login")


class SetupResolverStability(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="dsh-setup-resolver-")
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)

    def test_missing_home_copy_uses_the_bundled_vendor_script(self):
        self.assertEqual(resolver.resolve_setup_script(self.home), resolver.bundled_script_path())

    def test_old_home_copy_without_the_protocol_falls_back_to_vendor(self):
        local = self.home / "um_opencode_setup.py"
        local.write_text("# old copy without the recovery protocol\n", encoding="utf-8")
        self.assertEqual(resolver.resolve_setup_script(self.home), resolver.bundled_script_path())

    def test_home_copy_with_the_protocol_wins_over_vendor(self):
        local = self.home / "um_opencode_setup.py"
        local.write_text("# current copy\n" + "\n".join(resolver.RECOVERY_PROTOCOL_MARKERS) + "\n", encoding="utf-8")
        self.assertEqual(resolver.resolve_setup_script(self.home), local)

    def test_home_copy_still_wins_when_no_vendor_copy_exists(self):
        local = self.home / "um_opencode_setup.py"
        local.write_text("# old but only copy\n", encoding="utf-8")
        scripts_dir = self.home / "scripts"
        scripts_dir.mkdir()
        self.assertEqual(resolver.resolve_setup_script(self.home, scripts_dir), local)

    def test_the_marker_list_stays_in_sync_with_lib_paths_js(self):
        source = (ROOT / "lib" / "paths.js").read_text(encoding="utf-8")
        for marker in resolver.RECOVERY_PROTOCOL_MARKERS:
            self.assertIn("'" + marker + "'", source)

    def test_the_renew_and_visible_login_modules_resolve_an_existing_script(self):
        self.assertTrue(renew.SETUP_SCRIPT.is_file())
        self.assertTrue(visible.SETUP_SCRIPT.is_file())


if __name__ == "__main__":
    unittest.main()
