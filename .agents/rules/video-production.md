---
trigger: model_decision
description: Apply the 4-skill Option A video production pipeline (ai-film-director + color-logic + seedance-production-workflow + seedance-prompt-library + Agnes free Seedance 2.5 Flash profile) whenever designing, storyboarding, generating, or reviewing MVs, animated shorts, or covers in this workspace.
---

# Video & MV Production Pipeline (`dsh_pet` Option A Stack)

Whenever creating a narrative MV, animated pilot, Bilibili cover, or Seedance video clip in this workspace, follow this exact 4-stage pipeline instead of ad-hoc manual prompting:

1. **Stage 1 — Creative & Color Direction (`ai-film-director` + `color-logic`)**
   - Read `.agents/skills/ai-film-director/SKILL.md` to define a 1-sentence core hook, unique world per song (Anti-Cliché), character goals, physical causality, and minimal reference asset table.
   - Read `.agents/skills/color-logic/SKILL.md` for cover art, keyframe color hierarchy, focal contrast, and structure-preserving image edits.
2. **Stage 2 — Structured Plan & Seedance Prompts (`seedance-production-workflow` + `seedance-prompt-library`)**
   - Read `.agents/skills/seedance-production-workflow/SKILL.md` and `references/agnes-local-profile.md`.
   - Produce project deliverables (`brief.md`, `reference-map.md`, `plan.json`, `run-manifest.json`, `qa.md`) and validate `plan.json` with `.agents/skills/seedance-production-workflow/scripts/validate_plan.py` BEFORE generating video.
   - Select matching templates from `.agents/skills/seedance-prompt-library/references/style-library.md` (especially `anime-style-lock`, `character-reference-lock`, `music-beat-sync-mv`, `meme-comedy`).
3. **Stage 3 — Agnes AI Free Tier Execution (`agnes-image-2.5-flash` + `agnes-video-2.5-flash`)**
   - Generate 2K 16:9 keyframes first (`agnes-image-2.5-flash`, multi-ref `image: [...]` supported), visually inspect EVERY keyframe before animating.
   - Animate via `agnes-video-2.5-flash` (`4–12s`, `720P`, `mode: "keyframe"`, polite `10s` retry on `503 video_queue_full`, `max_conc=2`, strictly `$0.00` free models only).
   - Enforce IP rules: Xiaojingjing (lead) + tin-basin chibi DeepSeek pet girls (sidekicks), strictly closed lips, rigid undeformed props, forward-only 1.0× 24fps playback, clean full-bleed 1080p (zero red boxes / HUD / watermarks).
4. **Stage 4 — Quantitative + Rubric QA (`qa-rubric.md`)**
   - Verify optical-flow smoothness (`near_zero == 0`, balanced `mod3`), inspect 4-frame contact strips, and log grades (`0/1/2`) and any targeted single-shot repairs in `qa.md`.
