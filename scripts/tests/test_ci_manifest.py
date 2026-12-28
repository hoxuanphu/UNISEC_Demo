import copy
import json
import tempfile
import unittest
from pathlib import Path

from scripts.ci_manifest import (
    VALID_MODES,
    VALID_RUNTIME_MODES,
    active_static_shards,
    load_manifest,
    select_browser_cases,
    select_terrain_tests,
    validate_manifest,
)

REPO_ROOT = Path(__file__).resolve().parents[2]


class CiManifestTests(unittest.TestCase):
    def test_repo_manifest_has_zero_validation_errors(self):
        self.assertEqual(validate_manifest(REPO_ROOT), [])

    def test_validate_detects_unlisted_browser_script(self):
        manifest = copy.deepcopy(load_manifest(REPO_ROOT / "scripts" / "ci_suites.json"))
        manifest["browser_cases"] = [
            c for c in manifest["browser_cases"] if c["script"] != "check_workspace.py"
        ]
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "ci_suites.json"
            p.write_text(json.dumps(manifest), encoding="utf-8")
            errors = validate_manifest(REPO_ROOT, p)
        self.assertTrue(
            any("check_workspace.py" in e and "unlisted" in e.lower() for e in errors),
            errors,
        )

    def test_validate_detects_unlisted_terrain_test(self):
        manifest = copy.deepcopy(load_manifest(REPO_ROOT / "scripts" / "ci_suites.json"))
        manifest["terrain_tests"] = [
            t for t in manifest["terrain_tests"] if t["script"] != "test_phase7.py"
        ]
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "ci_suites.json"
            p.write_text(json.dumps(manifest), encoding="utf-8")
            errors = validate_manifest(REPO_ROOT, p)
        self.assertTrue(
            any("test_phase7.py" in e and "unlisted" in e.lower() for e in errors),
            errors,
        )

    def test_validate_detects_missing_file_duplicate_case_empty_shard_and_dep_mismatch(self):
        manifest = copy.deepcopy(load_manifest(REPO_ROOT / "scripts" / "ci_suites.json"))
        manifest["browser_cases"].append(copy.deepcopy(manifest["browser_cases"][0]))
        manifest["browser_cases"].append(
            {
                "id": "ghost_case",
                "script": "check_does_not_exist.py",
                "args": [],
                "shard": "gis",
                "mode": "static",
                "tiers": ["pr", "extended", "full", "release"],
                "needs_node": True,
                "needs_prepared_public": False,
                "needs_offline_zip": False,
            }
        )
        manifest["shards"]["empty_shard"] = {
            "mode": "static",
            "needs_node": False,
            "needs_prepared_public": False,
            "needs_offline_zip": False,
        }
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "ci_suites.json"
            p.write_text(json.dumps(manifest), encoding="utf-8")
            errors = validate_manifest(REPO_ROOT, p)
        joined = "\n".join(errors).lower()
        self.assertIn("duplicate", joined)
        self.assertIn("check_does_not_exist.py", joined)
        self.assertIn("empty_shard", joined)
        self.assertIn("needs_node", joined)

    def test_validate_detects_non_monotonic_tiers_and_mode_mismatch(self):
        manifest = copy.deepcopy(load_manifest(REPO_ROOT / "scripts" / "ci_suites.json"))
        for case in manifest["browser_cases"]:
            if case["id"] == "check_workspace":
                case["tiers"] = ["pr"]  # Missing extended/full/release!
                case["mode"] = "vite"  # Shard is static!
                break
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "ci_suites.json"
            p.write_text(json.dumps(manifest), encoding="utf-8")
            errors = validate_manifest(REPO_ROOT, p)
        joined = "\n".join(errors).lower()
        self.assertIn("tier", joined)
        self.assertIn("mode", joined)

    def test_select_browser_cases_enforces_tiers_and_conditional_triggers(self):
        manifest = load_manifest(REPO_ROOT / "scripts" / "ci_suites.json")
        pr_cases = {
            c["id"]
            for c in select_browser_cases(
                manifest,
                mode="pr",
                changed_flags={"media_e2e": False, "extended_e2e": False},
            )
        }
        full_cases = {c["id"] for c in select_browser_cases(manifest, mode="full")}
        self.assertIn("check_gis_storage_sync", pr_cases)
        self.assertIn("check_measurement_tools", pr_cases)
        self.assertIn("check_rescue_dispatch", pr_cases)
        self.assertIn("check_rescue_drill", pr_cases)
        self.assertIn("check_offline_package", pr_cases)
        self.assertNotIn("check_flyover", pr_cases)
        self.assertIn("check_flyover", full_cases)

        pr_media = {
            c["id"]
            for c in select_browser_cases(
                manifest,
                mode="pr",
                changed_flags={"media_e2e": True, "extended_e2e": False},
            )
        }
        self.assertIn("check_flyover", pr_media)

    def test_active_static_shards_returns_shard_dicts_with_runtime_flags(self):
        manifest = load_manifest(REPO_ROOT / "scripts" / "ci_suites.json")
        shards = active_static_shards(manifest, mode="pr")
        self.assertTrue(len(shards) >= 4)
        by_id = {s["id"]: s for s in shards}
        self.assertIn("rescue", by_id)
        self.assertTrue(by_id["rescue"]["needs_node"])
        self.assertTrue(by_id["rescue"]["needs_prepared_public"])
        self.assertNotIn("vite", by_id)
        self.assertNotIn("drill-offline", by_id)
        self.assertNotIn("media", by_id)

    def test_select_terrain_tests_respects_mode(self):
        manifest = load_manifest(REPO_ROOT / "scripts" / "ci_suites.json")
        pr_ids = {t["id"] for t in select_terrain_tests(manifest, mode="pr")}
        full_ids = {t["id"] for t in select_terrain_tests(manifest, mode="full")}
        self.assertIn("test_exporter", pr_ids)
        self.assertIn("test_phase7", pr_ids)
        self.assertNotIn("test_phase7_benchmark", pr_ids)
        self.assertIn("test_phase7_benchmark", full_ids)

    def test_select_cases_rejects_invalid_mode(self):
        manifest = load_manifest(REPO_ROOT / "scripts" / "ci_suites.json")
        self.assertEqual(VALID_MODES, ("pr", "extended", "full", "release"))
        self.assertEqual(VALID_RUNTIME_MODES, ("static", "vite", "drill", "offline"))
        with self.assertRaises(ValueError):
            select_browser_cases(manifest, mode="invalid-mode")
        with self.assertRaises(ValueError):
            select_terrain_tests(manifest, mode="invalid-mode")

    def test_parity_with_legacy_dear_web_workflow(self):
        manifest = load_manifest(REPO_ROOT / "scripts" / "ci_suites.json")
        legacy_core_44 = {
            "check_rescue_drill.py",
            "check_terrain_overlays.py",
            "check_workspace.py",
            "check_workspace_layers.py",
            "check_ui_layout.py",
            "check_landslide_visibility.py",
            "check_geodata_workspace.py",
            "check_basemap_recovery.py",
            "check_gis_draft_publish.py",
            "check_storage_migration.py",
            "check_gis_workspace_review.py",
            "check_gis_imagery_navigation.py",
            "check_landslide_areas.py",
            "check_citizen_mobile.py",
            "check_citizen_navigation.py",
            "check_citizen_photos.py",
            "check_main_local_roads.py",
            "check_map_inspector_layout.py",
            "check_panel_fit.py",
            "check_overview_navigation.py",
            "check_map_performance.py",
            "check_map_layer_order.py",
            "check_route_person.py",
            "check_live_devices.py",
            "check_resident_locations.py",
            "check_households.py",
            "check_route_logic.py",
            "check_rescue_dispatch.py",
            "check_coverage_cases.py",
            "check_warning_emphasis.py",
            "check_role_presentation.py",
            "check_map_symbol_consistency.py",
            "check_dataset_selection.py",
            "check_cartographic_evidence.py",
            "check_prepared_comparison.py",
            "check_strix_imagery.py",
            "check_selection_navigation.py",
            "check_focus_audit.py",
            "check_status_update.py",
            "check_landslide_display.py",
            "check_resident_capture.py",
            "check_route_profile_film.py",
            "check_local_route_film.py",
            "check_offline_package.py",
        }
        legacy_extended_25 = {
            "check_measurement_tools.py",
            "check_map_workspace.py",
            "check_layer_sources.py",
            "check_secondary_tools.py",
            "check_interaction_ux.py",
            "check_header_guide.py",
            "check_display_settings.py",
            "check_select_controls.py",
            "check_field_observations.py",
            "check_field_areas.py",
            "check_resident_workflow.py",
            "check_point_groups.py",
            "check_point_modes.py",
            "check_simplified_gis.py",
            "check_analysis_tools.py",
            "check_response_operations.py",
            "check_response_details.py",
            "check_gis_actions.py",
            "check_gis_detail_ownership.py",
            "check_response_gis_workflow.py",
            "check_marker_stability.py",
            "check_map_motion.py",
            "check_sketch_tools.py",
            "check_panel_usability.py",
            "check_session.py",
        }
        legacy_vite_5 = {
            "check_map_group_selection.py",
            "check_analysis_imagery.py",
            "check_surface_lines.py",
            "check_flyover.py",
            "check_gis_storage_sync.py",
        }
        legacy_terrain_10 = {
            "test_imagery_mosaic.py",
            "test_basemap_tone.py",
            "test_strix_sar.py",
            "test_planet_sources.py",
            "test_context_imagery.py",
            "test_local_network.py",
            "test_tile_texture.py",
            "test_commune_tools.py",
            "test_terrain_contract.py",
            "test_phase7.py",
        }
        self.assertEqual(len(legacy_core_44 | legacy_extended_25 | legacy_vite_5), 74)

        full_browser = {c["script"] for c in select_browser_cases(manifest, mode="full")}
        release_browser = {c["script"] for c in select_browser_cases(manifest, mode="release")}
        pr_browser = {c["script"] for c in select_browser_cases(manifest, mode="pr")}

        all_legacy_74 = legacy_core_44 | legacy_extended_25 | legacy_vite_5
        self.assertTrue(all_legacy_74.issubset(full_browser), all_legacy_74 - full_browser)
        self.assertTrue(all_legacy_74.issubset(release_browser), all_legacy_74 - release_browser)

        expected_pr = legacy_core_44 | (legacy_vite_5 - {"check_flyover.py"}) | {"check_measurement_tools.py"}
        self.assertTrue(expected_pr.issubset(pr_browser), expected_pr - pr_browser)

        pr_terrain = {t["script"] for t in select_terrain_tests(manifest, mode="pr")}
        full_terrain = {t["script"] for t in select_terrain_tests(manifest, mode="full")}
        self.assertTrue(legacy_terrain_10.issubset(pr_terrain))
        self.assertTrue((legacy_terrain_10 | {"test_exporter.py", "test_phase7_benchmark.py"}).issubset(full_terrain))


if __name__ == "__main__":
    unittest.main()
