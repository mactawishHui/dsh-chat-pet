---
trigger: always_on
description: Enforce Bilibili viewer feedback delivery policy: verify public visibility after replying to a comment, and automatically fall back to a sincere DM whenever a reply fails or is shadow-hidden.
---

# B 站观众反馈必达规范（评论发不出 / 吞评不可见 → 自动补发私信）

凡在 B 站自有视频下回复观众反馈（指出问题、提改进建议、夸奖或点歌）时，必须保证对方**真正看得到我们的回应**：

1. **统一走 `bili.replyCommentWithDmFallback(...)`**：
   - 先调用 `replyComment` 在自有稿件评论区回复；
   - 等待 ~4.5 秒后通过 **不带 Cookie 的匿名接口** (`checkReplyPublicVisibility`) 校验目标 `rpid` 是否对公众真实可见（防止 B 站阿瓦隆静默吞评或“仅自己可见”造成假成功）。
2. **失败或公开不可见时自动转私信**：
   - 若评论发送报错，或匿名校验确认公开不可见，立即调用 `bili.sendDm({ receiverId: uid, text })` 给该观众发一条真诚、温和、交代视频上下文的私信，让对方知道他的反馈已被我们认真看到、吸收并改进。
3. **安全边界**：
   - 仅对在自有稿件下主动留言/点歌的观众触发该私信兜底，严禁主动私信无关陌生人，严禁在他人视频下发评论。
