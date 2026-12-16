**发布后轻微意见核销**

已发布论文的轻微意见可以通过后续维护凭据核销。处理结果另存于原授权的修正台账，原审查回执、发布核验、正文与导图仍使用各自已有入口。核销命令只登记证据。

**生成预览**

```powershell
node scripts/v3/bilingual.mjs minor-reconcile-preview --vault-root <库根目录> --authorization-id <原发布授权> --proposals <JSON文件>
```

提案为数组。每项提供 `run`、`review_round`、`issue_id`、`review_receipt_fingerprint`、`conclusion`、`requirements` 和 `targets`。前四个身份字段从 `minor-status` 取。结论说明原意见的哪些具体要求已经满足。

每个要求提供 `id`、`goal`、`target_ids` 和 `required_languages`。把所有必要位置列在 `targets`。每个目标提供唯一 `id`、登记 `path`、`language`、`kind`、`anchor`、原错误 `before`、核对后的 `after` 及 `evidence`。正文目标的 `kind` 为 `body`，锚点取实际所属标题。标题目标为 `heading`，锚点取当前标题。导图目标为 `canvas`，锚点取卡片 ID。共享页要求同一页面的双语说明分别列出。标题调整应列足标题本身、当前所涉的目录和正文链接，以及已登记导图内的关联卡片。

每个目标的 `evidence.kind` 取以下值。

|凭据|所需字段与判定|
|---|---|
|`transaction`|`runs` 为依时间排序的维护运行编号。校验各次签名事务、批准、核验清单、目标前后哈希与备份链。|
|`minor-result`|`authorization_id` 和 `plan_sha256` 对应原授权下已核验的锁内正文修改。匹配到同一原意见、计划写入、前像、备份和结果。该形式沿用轻微正文修正范围。|
|`missing`|保留待核。可用本地前后像和临时日志定位缺证环节。|
|`content`|`gap` 写明缺少的历史证据。目标内容及其关联通过后返回 `confirmation_required`。登记还需要单独的明确批准。|

预览只读，返回逐项状态和 `plan_sha256`。同一意见的全部必要目标都要通过。目标缺失、语言有缺项、已知链接失效或目录还指向旧标题时，该项保持待核。

**登记和查看状态**

```powershell
node scripts/v3/bilingual.mjs minor-reconcile-apply --vault-root <库根目录> --authorization-id <原发布授权> --proposals <JSON文件> --plan-sha256 <预览哈希>
```

使用同一提案和已核对的预览哈希。若所选范围含 `confirmation_required`，还需传入 `--confirmation-id <独立批准编号>` 和 `--user-reply <明确批准原话>`。这个批准绑定该预览中的准确目标与现有内容。它只确认当前内容。申请只登记证据齐备的事项时，可将提案限于这些事项后重新预览。

登记命令持有发布锁时重新验证当前登记和证据。重复提交相同有效预览只保留一条记录。使用 `minor-status` 查看原台账计数 `raw_counts` 和即时有效计数 `effective_counts`。业务目标文字、锚点或可核验凭据失效后，该项回到待核。无关段落、导图几何或登记代次变化与目标重新核验分开判断。

Eval 保留判断使用即时有效计数。核销本身不执行回收，各篇仍受原保留策略、发布、依赖及删除授权约束。
