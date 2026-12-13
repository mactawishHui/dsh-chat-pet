---
trigger: always_on
description: Enforce strict 3-way code parity (local repo == GitHub == remote QQ server dsh-pet) and mandatory daemon restarts whenever fixing bugs or shipping changes in dsh_pet.
---

# `dsh_pet` 三端强一致同步与重启规范（本机 = GitHub = `dsh-pet`）

任何涉及唱歌、字幕对齐、MV 生成、封面、B 站投稿、曲库或 QQ 机器人的改动，**绝不允许只停留在本地或只推 GitHub**，必须完成三端同步并验证远端生效后才能宣布完成：

## 1. 核心文件部署映射（本机 → `dsh-pet`）
- `templates/humanized-sing-engine.mjs` → `/opt/qq-cover/humanized-sing-engine.mjs`
- `templates/vocal-humanizer.py` → `/opt/qq-cover/vocal-humanizer.py`
- `templates/mv-maker.mjs` → `/opt/qq-cover/mv-maker.mjs`
- `templates/mv-renderer.py` → `/opt/qq-cover/mv-renderer.py`
- `templates/cover-maker.py` → `/opt/qq-cover/cover-maker.py`
- `templates/agnes-video-client.mjs` → `/opt/qq-cover/agnes-video-client.mjs`
- `templates/bili-studio.mjs` / `templates/bili-client.mjs` → `/opt/qq-cover/`
- `templates/song-recommendations.json` / `curated-songs-catalog.json` → `/opt/qq-cover/`

## 2. 必须执行的校验与重启清单
1. **语法与密钥扫描**：本机执行 `node --check` / `python3 -m py_compile`，推送 GitHub 前扫描确认无密钥/Cookie 泄露。
2. **远端部署 + MD5 校验**：串行 `scp -o ConnectTimeout=15` 同步至 `dsh-pet`，核对本机 `md5` 与远端 `md5sum` 100% 一致。
3. **常驻进程重启（防内存缓存旧代码）**：
   - 改了 `humanized-sing-engine.mjs` → **同时重启 `bili-studio` 和 `qq-tts`**（`qq-tts/service.mjs` 静态 `import` 了该文件）。
   - 改了其他 `/opt/qq-cover/` 文件 → 重启 `bili-studio`。
   - 改了 `/opt/qq-bridge/src/` 文件 → 重启 `qq-bridge`。
   - 确认 `systemctl is-active bili-studio qq-bridge qq-tts pet-portal` 全部为 `active`。
4. **同步 GitHub**：提交并推送至 `origin/main`，保证本机、GitHub、远端服务器三端完全一致。
