---
name: cutroom
description: Control the local open-source Cutroom video editor via its 24 white-box MCP tools (48 atomic commands, isolated edit sessions, composite frame inspection, local zero-VIP AI models, and personal clip presets). Use whenever the user asks to edit video, anime commentary, subtitles, audio stems, cutouts, slow-mo interpolation, or export MP4/SRT in Cutroom.
---

# Cutroom White-Box Editing Skill

Cutroom exposes **deterministic, transparent timeline commands** directly to the Agent (not a black-box prompt proxy). Always use the MCP tools cleanly and verify visually before exporting.

## Core Discipline

1. **Always start with `project_summary`** (and `editor_context` when collaborating in `window` mode). Never hardcode track IDs like `trk_a1` or `trk_t1` — new projects start with **only 1 main video track** (`主视频 V1`). Canonical top-to-bottom track order is `effect → text → video → audio`.
2. **Fetch schemas on demand**: call `command_schema` with a keyword (e.g. `mask`, `color`, `extract_audio`, `replace_clip_asset`) instead of guessing params.
3. **Prefer `begin_edit_session` for multi-step edits**: batch tentative cuts/subtitles/ducking inside an isolated session, inspect with `inspect_frames({ editSessionId })`, then commit as **1 Undo node** via `review_edit_session` (or discard cleanly).
4. **Use `run_sandbox_script` for repetitive bulk logic**: e.g. uniform styling across 50 subtitle clips, beat-aligned cuts, or batch marker generation.
5. **Respect track-kind compatibility**: video/image clips belong on `video` tracks, audio on `audio`, text on `text`, adjustment layers on `effect`. When using `add_clip`, omit `trackId` to auto-create the right track if missing.
6. **Verify visually & deterministically**: before calling `export_project`, run `audit_timeline` (fix un-ducked BGM, gaps, black frames, or missing assets) and call `inspect_frames` with `composite: true` (default) to confirm actual rendered composition, subtitles, rounded corners, PIP, and color grading.
7. **Check local AI readiness first**: call `ai_status` before invoking `transcribe_media` (default `sensevoice-int8`, or `small` with hotwords), `cutout_media` (`ISNet-Anime`), `separate_audio` (`Kim_Vocal_2`), `denoise_audio` (`DeepFilterNet3`), `interpolate_video` (`rife-ncnn-vulkan`), or `byok_ai`. Never silently download multi-GB models to `C:`.
8. **Personal presets & subtitle roles**: use `manage_personal_presets` (Option B physical slices in `data/presets/media/`). Mark spoken captions with `textRole: 'subtitle'` (default for `import_srt`, `transcript_to_subtitles`, and subtitle tracks) and persistent headers/kickers with `textRole: 'title'`; use `apply_subtitle_style_all` to restyle captions without overwriting text, `resolve_overlaps` to split colliding tracks, `set_clip_flags` to disable/color-tag clips, `relink_asset` for moved files, and optional `srtTrackId` on `export_project`.
9. **Never leak secrets**: `byok_ai({ action: 'status' })` masks API keys; never read or print `data/byok.json` or `data/automation.json` tokens.

## Typical Anime Commentary Workflow

1. `project_summary` → `import_media` (voiceover WAV, anime episode MKV, BGM, memes)
2. `transcribe_media` (`model: "sensevoice-int8"`, `autoRemoveFillers: true`, `autoSubtitles: true`)
3. `analyze_media` (silences, scene cuts, beats, integrated LUFS)
4. If the commentary track has mic hiss → `denoise_audio`; if anime clip has BGM under dialogue → `separate_audio`
5. If a meme/character needs a floating cutout → `cutout_media` (automatically placed on PIP track)
6. Use `begin_edit_session` → `dispatch_commands` (`add_clip`, `duck_bgm_under_voice`, `set_color`, `set_transform`, `extract_audio`, `replace_clip_asset`)
7. `audit_timeline` → `inspect_frames` (`mode: "contact-sheet"`, `composite: true`, optional `editSessionId` before commit) → `review_edit_session` → `export_project`
