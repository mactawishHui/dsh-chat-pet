---
trigger: always_on
description: Enforce Bilibili viewer comment & feedback rules: reply-first without liking when public replies work, fall back to like + DM when comments fail or are shadow-hidden, and never @-mention viewers in comments on new releases.
---

# B 站观众评论与反馈运营规范

1. **能评论就回复评论（不点赞）；不能评论就点赞（失败/吞评并补私信）**：
   - 保持 `commentMode: "auto"`、`autoLikeComments: false`；观众评论自有视频时直接通过 `bili.replyCommentWithDmFallback(...)` 回复，**公开回复成功时不再额外点赞**；
   - 回复后等待 ~4.5s 通过**不带 Cookie 的匿名接口** (`checkReplyPublicVisibility`) 校验目标 `rpid` 是否对公众真实可见；
   - 若无法公开评论（发送报错、匿名校验确认吞评/仅自己可见、或超配额/受限）：**立即给原评论点红心赞 (`likeComment`)**；若因报错或吞评导致对方看不到回复，**同时自动调用 `bili.sendDm(...)` 补发真诚私信**，让观众知道反馈被认真看到和吸收。
2. **新歌严禁在评论区 `@` 艾特别人或回旧评论叫人“回来看”**：
   - 永久保持 `replyToRequesterComments: false`，防触发 B 站阿瓦隆风控；
   - 评论正文防火墙（`bili-firewall.mjs`）自动剥离评论中的 `@昵称`，人设与提示词严禁承诺“出新歌回评论区 @ 你回来看”。
3. **安全边界**：
   - 仅限互动主动在自有稿件下评论/点歌的观众，严禁主动私信无关陌生人，严禁在他人视频下发评论。
