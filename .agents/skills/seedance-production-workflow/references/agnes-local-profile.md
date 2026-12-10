# Agnes AI Free Tier & DeepSeek 大肥鱼 IP Local Profile

Local operational profile for `dsh_pet` video production. Always combine this profile with `seedance-production-workflow`, `seedance-prompt-library`, `ai-film-director`, and `color-logic`.

## 1. Verified Provider Endpoints & Hard Limits (Agnes AI China)

- **API Base**: `https://api.agnes-ai.cn/v1`
- **API Key Source**: Read from `AGNES_API_KEY` env var or server-only file `/opt/qq-cover/agnes_apikey.txt` (`chmod 600`). **Never hardcode or commit keys.**
- **macOS Client Note**: Local Python `urllib` may fail TLS verification; use `curl` subprocesses or Node `fetch`.

| Modality | Model | Cost | Endpoint | Verified Capabilities & Constraints |
| --- | --- | --- | --- | --- |
| **Keyframe / Ref Image** | `agnes-image-2.5-flash` | `$0.00` (free trial) | `POST /v1/images/generations` | Supports `size: "2K"`, `ratio: "16:9"` (outputs `2624×1472`), and **multi-image I2I editing** via top-level `"image": ["data:image/...;base64,..."]` (up to 3–5 refs). Fast (~12–20s), no evening queue blocks. |
| **Video (Seedance 2.5 Flash)** | `agnes-video-2.5-flash` | `$0.00` (free trial) | `POST /v1/videos` -> poll `GET /v1/videos/{task_id}` | `mode: "keyframe"`, `first_frame` (and optional `last_frame`) as `data:image/jpeg;base64,...` resized to `1280×720`; `seconds`: `"4"` to `"12"` (recommend `"6"`–`"8"` per act); `size`: `"720P"` hard cap (`1280×720 @ 24fps`, zero visible watermark). |

### Queue & Budget Guardrails
- **NEVER call paid models** (`agnes-video-2.5` without `-flash`, etc.) unless explicitly approved by the user.
- **Evening Rush Hour (`18:00–22:00 CST`)**: `POST /v1/videos` frequently returns `HTTP 503 {"code":"video_queue_full"}`. This does **not** consume quota; retry politely every `10s–12s` until accepted.
- **Concurrency**: Respect `max_conc=2` active video tasks (`429` triggers if exceeded).
- **Zero-Quota Circuit Breaker**: If `401/402/403` or persistent `429` occurs with 0 active tasks, degrade gracefully to high-res keyframe Ken Burns picture-book mode rather than failing the pipeline.

## 2. Canonical IP Character Lock Rules (`DeepSeek 大肥鱼` Universe)

Always enforce `character-reference-lock` + `anime-style-lock` from `seedance-prompt-library`:

### Lead Character (`Ref_Lead`): 小鲸鲸 / DeepSeek 大肥鱼
- **Inherit**: Maturely proportioned 2D theatrical anime girl, long flowing sky-blue gradient hair with wispy bangs, light-blue whale-fin ear ornaments, vivid sapphire-blue anime eyes, expressive brows, glossy sky-blue whale tail curving behind the hem, crisp dark ink cel linework + 2–3 step cel shading.
- **Role Adaptability**: Wardrobe adapts faithfully to each song's unique world (e.g. Ming dark-teal official robe + winged `乌纱帽` for 海鲸瑞; black-gold Daoist robe for 嘉靖鲸; crimson official robe for 严府; modern oversized hoodie at desk).
- **Do Not Inherit**: Previous song's background, props, or lighting; generic 3D plastic CG face; photorealistic skin texture; open-mouth singing pose.

### Comedic Sidekicks (`Ref_ChibiPet` + `Ref_Tiepen`): 头顶不锈钢铁盆的 Q 版 DeepSeek 宠物娘
- **Canonical Sources**: Server master `deepseek娘.png` (`/opt/qq-bridge/assets/deepseek娘.png`) + `blue-fish-archive` `deepseek-ding-tie-guo.webp`.
- **Inherit**: Ultra-cute 2-head-tall chibi proportions, wavy royal-to-sky-blue hair, dark-navy whale-fin ears with white scalloped undersides sticking out sideways, dark navy Victorian maid dress with crisp white ruffled apron featuring the small blue whale emblem, gold hem trim, white socks, navy Mary Jane shoes, tiny glossy blue whale tail, and an **oversized shiny silver stainless-steel metal basin (`不锈钢铁盆`) worn upside-down on the head like a helmet** (wide rolled rim sitting just above the eyebrows).
- **Acting Principle (`meme-comedy`)**: Keep their faces deadpan, stern, and intensely serious even during absurd gags (e.g., balancing a heavy Ming black coffin atop their iron basins, fanning a Daoist brazier, sipping tea calmly during chaos).

## 3. Non-Negotiable Visual & Motion QA Standards

1. **Keyframe Gate**: Every generated keyframe MUST be visually inspected before submitting to `agnes-video-2.5-flash`. Reject deformed anatomy, wrong prop counts, unwanted text/watermarks, or photorealistic drift.
2. **Style Exclusion Tail (`anime-style-lock`)**: Always explicitly exclude: `photorealistic, live-action, 3D plastic CG, generic 3D face, thick messy outlines, text, captions, watermarks, UI borders, red HUD boxes`.
3. **Zero-Flaw Motion Iron Laws**:
   - **Strictly closed lips** (never open-mouth lip-sync singing).
   - **No instrument-playing hand close-ups** (prevents off-beat plucking artifacts).
   - **Rigid props stay solid** (coffins, scrolls, hats, iron basins, cups, architecture never bend or morph).
   - **Forward-only 1.0× native 24fps playback** (NEVER ping-pong forward/reverse!).
4. **Post-Render Quantitative & Visual QA**:
   - Upscale `720P -> 1920×1080` via `ffmpeg` (`lanczos` + subtle `unsharp=5:5:0.45:5:5:0.0`), compose clean bottom cinema scrim + crisp Ming/Songti subtitles + discreet top-right signature (`DEEPSEEK 大肥鱼 · 小鲸鲸`), zero red boxes.
   - Verify optical-flow smoothness (`near_zero == 0`, balanced `mod3` frame deltas across all frames) and visually grade a 4-frame contact strip using `qa-rubric.md` before final delivery.
