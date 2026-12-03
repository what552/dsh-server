# Harness 移动端 API

手机 App 可以先匿名读取 `GET /api/v1/capabilities`。当 `features.mobileApi` 为 `true` 时可使用 v1。0.12.0-alpha.13 起 `mobileApiVersion: 2`，保留 v1 接口；按 `features.mobilePermission / mobileModel / mobileAsr / mobileDrive / mobileAccount` 分别显示控件。旧客户端应忽略未知 JSON 字段和事件类型。兼容更新仅增加字段。

以下路径都以 `/api/v1/mobile` 为前缀。使用 HTTPS。除语音和文件分片外，POST 使用 `application/json`。除两个登录入口外，每个请求均需携带 `Authorization: Bearer <token>`，包括打开和重连 SSE。登录挑战、设备令牌和浏览器 Cookie 用途各异。App 可将设备令牌保存在系统钥匙串。会话和设备时间戳为 Unix 毫秒，网盘的 modified 使用 ISO 8601。

## 设备与账号

| 方法与路径 | 请求 | 成功响应 | 主要错误 |
| --- | --- | --- | --- |
| POST `/login` | `{"email":"me@example.org","password":"…"}` | 200 `{"deviceId":"…","token":"…","expiresAt":1800000000000}`。已启用 TOTP 时返回 202 `{"challenge":"…","totp":true}` | 401 凭据错误，429 登录限流 |
| POST `/login/totp` | `{"challenge":"…","code":"123456"}`。登录也可使用一次性恢复码 | 200，同登录成功 | 401 挑战、验证码或恢复码无效，429 限流 |
| POST `/verify` | 开启 TOTP 时传 `{"code":"123456"}`，其他账号传 `{"password":"…"}` | 200 `{"ok":true}` | 401 验证失败，429 限流 |
| POST `/push-devices` | `{"platform":"apns","token":"…"}`。通道取 `apns` 或 `fcm`，标识为 16–4096 个字母、数字或 `_:.-`。重复登记替换当前设备的值 | 200 `{"ok":true}` | 400 登记无效 |

每次成功登录新增一台「iPhone · App」设备。服务端只保存登录令牌的 SHA-256 摘要。设备连续 30 天无请求会过期，每次使用受保护接口均重新计算期限。Web 账号页可以吊销该设备，正在打开的实时流会关闭，下次请求返回 401。重连和重新登录是两个不同动作。收到 401 时应让用户重新登录。

## 会话与审批

共享对话使用端云稳定 ID。远控私有对话使用服务端返回的 `mac:<来源>:<原生会话 ID>`，客户端应把 ID 作为不透明字符串传回。工作区用网盘根目录的相对路径表示，根目录为 `.`。单个会话的 `mode` 取 `local`（Mac）、`cloud` 或 `hybrid`（云+端）。App 默认从云端发起 hybrid 轮次。以「在本机执行」开头，或发送「本机执行」「本地执行：任务」时，只有这一轮交给已配对的电脑。需要本机验证时返回 428，下一轮普通消息仍在云端执行。文件引用使用当前账号网盘的相对路径。

| 方法与路径 | 参数或 JSON 请求 | 成功响应 | 主要错误 |
| --- | --- | --- | --- |
| GET `/sessions` | 可选 `q` 标题子串、`scope=shared`（只取共享项）、`offset`（默认 0）、`limit`（1–100，默认 50） | 200 `{workspaces:[{path,sessions:[{id,title,updatedAt,mode,running,pendingApproval}]}],nextOffset,eventId}`。running 为 local、cloud 或 null。先分页共享项再分页在线 Mac 的授权私有项，各自按更新时间倒序，隐藏已归档项。私有组带 `source:"mac"` | 400 分页或查询无效 |
| GET `/sessions/{id}/messages` | 可选 `limit`、`before` | 200 `{items,nextBefore}`。从最新往前取，传回上一页的 nextBefore 取更早记录，null 表示结束 | 400 分页无效，404 会话不存在 |
| GET `/sessions/{id}/trace` | 同 messages | 200 `{items,nextBefore}`。列出工具和后台任务步骤，能匹配调用起点的工具结果带 durationMs | 400、404 |
| POST `/sessions` | `{"cwd":".","title":"资料整理","mode":"cloud"}`。字段均可省略，默认根目录、空标题、云端 | 201 `{"id":"…"}` | 400 目录或模式错误，503 实例未就绪 |
| POST `/sessions/{id}/send` | `{"text":"总结附件","files":["测试/资料.md"],"key":"app-123"}`。files 和 key 可省略，最多 16 个文件。重试同一条消息沿用 key。文本和展开后的引用合计最多 8000 个字符 | 200 `{"ok":true}` 表示执行端已接受 | 400 参数无效，404 文件或会话不存在，409 Mac 离线、已断开或尚未同步，428 需要验证 |
| POST `/sessions/{id}/stop` | `{}` | 200 `{"ok":true}`，停止当前回复。空闲会话也返回成功 | 404、409、428 |
| POST `/sessions/{id}/mode` | `{"mode":"local"}` | 200 `{"mode":"local"}` | 400 模式无效，404 会话不存在，409 需先停止当前回复 |
| GET `/approvals` | 无 | 200 `{items:[{id,conversationId,side,toolName,reason?,createdAt}]}`，跨会话 | 401 设备无效 |
| POST `/approvals/{id}` | `{"outcome":"allowed-once"}` 或 `{"outcome":"rejected"}` | 200，共享审批对象含最终 outcome；私有审批返回 `{"ok":true}`，可查询审批列表或实时流确认 | 400 结果无效，404 审批不存在，409 Mac 拒绝或审批结束，428 需要验证 |
| GET `/status` | 无 | 200 `{instance:{online},macs:[{id,name,lastSeen}],macReady,drive:{usedBytes}}`。在线依据最近心跳与设备活动；macReady 表示控制通道可接单 | 401 设备无效 |

消息包含 cursor、原生事件位置 seq、time、type、text 和 attachments。附件描述包含 attachmentId、bytes 和可选的 name、mediaType。工具事件可带 name、callId、durationMs；审批历史包含审批 id 和结果。轨迹和消息可以交叉引用同一个原生事件。列表变动时可从首页重新获取工作区分组。

首次让本机执行和本机操作窗口到期后，服务端返回 428。在 App 内调用 verify，然后重试原请求。Mac 按现有授权和断开状态做最终判断。从 alpha.15 起，能力清单的 `remoteExecutionWindowSeconds` 为 21600。每次成功的本机操作可从当时起延长 6 小时。仅浏览列表、刷新流或操作云端不会续期。账号安全设置继续使用独立的近期验证期限。审批、停止和发送都经过此检查。

## Mac 私有对话

远控必须由 Mac 用户对相应工作区或单个会话开放。App 使用同一组消息、轨迹、发送、停止和审批接口，私有会话始终在 Mac 上运行。审批 ID 由服务器分配，整串原样带回。Mac 离线时，共享列表仍可访问，私有条目从发现结果中消失。通过已收藏的私有会话 ID 读取会返回 409。撤回授权同样会阻止读取历史和重放旧游标。发送被「立即断开」拒绝后，App 应保留草稿并提示用户。

读取私有历史和续播需要 Mac 插件 0.12.0-alpha.4 或以上。升级时沿用已配对的设备和已开放的对话。私有会话正文来自 Mac 的原生会话日志。流式片段和审批变化保存在该配对 Mac 的私有 SQLite 回放文件，持久消息和工具步骤在回放文件中仅保存原生序号。平台与云端实例只在内存中转发响应。平台审计仅保存操作和标识。App 可以使用 `?scope=shared` 仅订阅共享流或查询共享审批。

## 实时流

`GET /events` 返回 `text/event-stream`。首次加载会话列表后，使用 `GET /events?after=<eventId>` 衔接列表快照。新订阅不带游标时从当前时刻开始。断线重连传 `Last-Event-ID: <最后已处理的 ID>`。请求头优先于 after。游标是账号内的不透明值。只有共享流时可为整数，合并 Mac 时为 `共享位置~Mac来源~Mac位置`。App 应按字符串原样保存，并为每个账号和服务器独立保存游标。凭据仍然放在 Authorization 头中。服务端依次重放其后的记录，再继续发送新记录。客户端处理成功后保存 ID，并按 ID 去重。游标格式错误返回 400，超出当前账号日志末尾返回 409，需重新读取列表。

```text
id: 41
event: text.delta
data: {"conversationId":"abc","data":{"turn":3,"itemId":"draft","replace":false,"text":"完成"}}

```

| 事件 | 数据或处理方式 |
| --- | --- |
| reset | Mac 回放来源或游标失效。重新获取会话列表和新的 eventId，再订阅 |
| ready | `{}`，携带本次起始游标 |
| message | 消息投影，同历史的原生 seq。持久化消息到达后用它替换该轮草稿 |
| text.delta | itemId、text、replace；共享对话另带 turn。replace 为真时替换该项，否则追加。一次事件可以含多个字符 |
| tool | 实时步骤为 `{turn,item}`，落盘后为含 seq 和 type 的轨迹项 |
| approval.open | id、side、toolName、reason、time |
| approval.closed | id、outcome。任务收尾清理时 outcome 为 dismissed |
| status | 会话标题、位置、工作区、运行端、轮次或归档状态变化。仅合并事件携带的字段 |
| push.approval | 审批通知事件，含审批 id |
| push.taskEnded | 当前轮次的 turn/end 记录。一次轮次结束可以包括中止或失败 |

共享对话的 `GET /sessions/{id}/messages` 和 `GET /events` 的 `message` 使用同一条显示规则。`user/message` 仅在原生 `source.kind` 为 `user` 时对 App 可见。`agent/inbox/spliced` 只拼接用户追加的文本和附件；整批都由 Harness 注入时，该事件从历史和回放中省略。筛选依据是原生来源，用户自己输入的 `<system-reminder>` 字样仍会显示。消息投影的 `source` 为 `user` 或 `assistant`，工具投影为 `tool`，运行状态等系统投影为 `system`。游标可以不连续，App 原样传回即可。

除 `catalog`、`ready` 和 `reset` 外，每个事件的 JSON 外层为 `{conversationId,data}`。以冒号开头的 SSE 注释是心跳。推送登记与推送事件可供扩展消费，开源服务不向 APNs 或 FCM 投递。

## 原生输入框（v2）

以下目录每次从原生 Harness 服务读取。App 显示返回的 label、选项和默认值。未安装或卸载自动审查插件的执行端，其目录中没有 auto。默认查询账号的云端实例。编辑已有会话时应传 `?sessionId=<id>`，以取得实际执行端的选项，包括已授权的私有会话。

| 方法与路径 | 请求 | 成功响应 |
| --- | --- | --- |
| GET `/permission-presets` | 可选 sessionId | `{defaultPreset,items:[{id,label,description}]}` |
| GET `/models` | 可选 sessionId | `{default:{provider,model,reasoningEffort?},items:[{provider,model,label,reasoningEfforts?,defaultEffort?}]}` |
| POST `/sessions/{id}/permission` | `{"preset":"workspace-write"}` | 共享会话返回 `{ok:true}`。私有会话返回执行端确认的 `{preset,model}` |
| POST `/sessions/{id}/model` | `{provider,model,reasoningEffort?}` | 同上。从下一次模型请求起生效 |
| POST `/sessions` | 原有字段外可传 `permission:"read-only"` 和 `model:{provider,model,reasoningEffort?}` | 201 `{id}` |
| POST `/asr` | 原始录音字节，Content-Type 为实际 MIME | 200 `{"text":"转写结果"}` |

列表项和 `status` 增量包含 `permission:{preset,pending}` 和 `model:{provider,model,reasoningEffort?}`。旧设备尚未上报的字段可能缺省。pending 表示用户选择仍待配对同步。本机操作需要再验证时返回 428，App 保留原设置，用户验证成功后再重试。无效模型、推理强度或预设返回 400。编辑私有会话及本机执行的共享会话，需要执行端插件支持 v2。

手机录音使用 AAC、16 kHz、单声道、64 kbps、`audio/mp4`，录音端最长 299 秒。服务器接受 Web 使用的 mp4、webm、ogg、wav 音频 MIME，每次最多 8 MiB。手机与 Web 共用当前账号的转写处理函数。DashScope 使用 `qwen3-asr-flash`；千问 Token Plan 使用 Web 在其专属端点配置的 `qwen-audio-3.0-asr-flash`。空录音、格式不支持或账号缺少密钥都会返回中文 `{error}`；上传超过上限返回 413。

### 快速加载会话

首次打开可用 `GET /sessions?catalog=deferred` 直接取得共享会话及 eventId。随后订阅 `GET /events?catalog=deferred&after=<eventId>`，流先发 ready 和共享事件，本机目录就绪后另发 `event: catalog`，数据为 `{scope:"mac",workspaces:[...]}`。这是一份获准访问的完整本机目录快照；分页和标题筛选应用在客户端。收到快照后保存其复合游标，断线按原方式重连。兼容旧 App 的默认列表仍会等候在线本机。共享执行端约每 125 毫秒采集当前进度，单条 delta 可包含多个字符。

## 网盘（v2）

所有路径相对于当前账号的网盘根目录，根目录用空串。文件夹列表、上传结果和 Web 共享同一份文件和版本号。JSON 中的 etag 原样传回。文件路径含中文、空格或特殊字符时，用 URL 查询参数编码。

| 方法与路径 | 请求 | 成功响应 |
| --- | --- | --- |
| GET `/drive/tree?path=资料` | 省略 path 读取根目录。可选 cwd 为当前会话的网盘相对目录，用于生成从该工作区出发的 reference | `{path,etag,entries:[{id,path,name,directory,size,modified,etag,sha256,reference}]}`，仅当前层 |
| GET `/drive/file?path=…&etag=…` | 可选单个 `Range: bytes=0-4095`，也支持开放结尾和后缀范围 | 200 全文或 206 部分字节，含 MIME、Content-Length、ETag。206 带 Content-Range |
| POST `/drive/mkdir` | `{path,etag}`，传上级目录 tree 的 etag | 新目录条目 |
| POST `/drive/move` | `{path,to,etag}`，传源条目的 etag | 移动后的条目，可用于重命名 |
| POST `/drive/remove` | `{path,etag}` | `{ok:true}`，与 Web 一样无需近期再验证，非空目录返回 409 |
| POST `/drive/uploads` | `{id,path,size,sha256,etag?}`。id 是客户端生成的 UUID，覆盖文件时带当前 etag | `{chunkSize,uploaded:[分片序号],result?}` |
| POST `/drive/uploads/{id}/chunks/{index}` | 从 0 开始，按 chunkSize 切片，原始字节用 `application/octet-stream` | `{ok:true}` |
| POST `/drive/uploads/{id}/complete` | `{}` | 校验长度和 SHA-256 后返回文件条目。重试相同上传返回已完成的条目 |

上传中断可用同一个 id 和参数重新初始化，跳过已收到的分片。缺少目录操作 etag 返回 400，版本冲突返回 409，资源不存在或其他账号的上传返回 404，无法满足 Range 返回 416 和 `Content-Range: bytes */总长度`。在输入框插入条目的 reference，例如 `@"资料/周 报.pdf"`。通过 send 的 files 字段发送时，传根目录相对 path。写操作成功或收到 409 后重新读取当前目录。

## 手机账号管理（v2）

登录和 TOTP 确认时可传 `platform: "android"`，设备列表会显示「Android · App」。iOS 及未指定平台的旧客户端显示「iPhone · App」。

这些请求使用当前手机的 Bearer 令牌。敏感操作与 Web 共用近期验证窗口，收到 428 后调用 `POST /verify` 并重试。普通修改密码沿用 Web 行为，现存会话继续有效。

| 方法与路径 | 请求 | 成功响应 |
| --- | --- | --- |
| GET `/account` | 无 | `{email,totp}` |
| GET `/connections` | 无 | `{devices,sessions}`。设备有 id、name、type、created、lastSeen、ip、expires、current。浏览器会话带 id、browser、created、lastSeen、ip、expires、current |
| POST `/connections/devices` | `{id}` 或 `{id:"others",keep:设备ID}`，手机省略 keep 时保留本机 | `{ok:true}` |
| POST `/connections/sessions` | `{id:浏览器会话ID}` 或 `{id:"others"}` | `{ok:true}` |
| POST `/security/password` | `{password:新密码, currentPassword:当前密码, code?:验证码}`，新密码 12–1024 字符；已开启二次验证时必须带 `code` | `{ok:true}`；当前密码或验证码不对返回 401 |
| POST `/security/begin` | `{currentPassword:当前密码}` | `{secret,uri}`，用 otpauth URI 添加验证器；当前密码不对返回 401 |
| POST `/security/confirm` | `{code}` | `{recoveryCodes:[...]}`，保存一次性恢复码 |
| POST `/security/disable` | `{password,code}` | `{ok:true}` |
| POST `/logout` | `{}` | `{ok:true}`。立即吊销当前设备令牌、关闭其活动实时流，再次使用返回 401 |

## 错误

普通接口的错误响应均为 `{"error":"说明"}`。客户端用 HTTP 状态决定处理方式。所有受保护路由都可能返回 401。按需重试 429（限流）、502（容器返回无效响应）、503（实例暂不可用）。400 表示参数错误，403 表示来源或权限无效，404 表示资源不可见，405 表示方法无效，409 表示状态冲突，413 表示请求体过大，415 表示需要 JSON，428 表示 Mac 执行窗口需要重新验证。已开始的 SSE 遇到吊销或网络故障时以关闭连接结束。Mac 离线期间同一条流继续传递共享事件，原 Mac 恢复在线后从客户端游标补发私有事件。

## 等待回答与恢复进行中的对话

服务器通过 `features.mobileQuestions` 声明支持提问卡片。会话列表的 `waitingForAnswer` 用于概览。进入对话或重新连接时，请读取 `GET /sessions/{id}/live`。返回值含 `running`、当轮用户输入 `prompt`、生成中的 `text`、工具和回复条目 `items`、待答 `questions` 和 `eventId`。将快照与历史消息按轮次合并，然后从该游标恢复事件。私有本机会话的历史和回放保存在获授权的电脑上。

`question.open` 与 `question.closed` 均带 `conversationId` 和 `card`。以卡片 id 去重，收到关闭事件后移除对应卡片。卡片包含 `id` 和 `questions`，每题有 `id`、`question` 和可选的 `multiSelect`、`options`，选项支持 `label` 和 `description`。`push.question` 提醒概览更新，开源版只产生事件。

通过 `POST /sessions/{id}/answer` 提交 `{"card":"卡片ID","answers":[{"id":"题目ID","selected":["选项文字"],"custom":"其他回答"}]}`，跳过整张卡片使用 `{"card":"卡片ID","skip":true}`。成功返回 200。未知选项或单选题多选返回 400，问题已结束返回 409，本机需要重新验证时返回 428。任一端完成回答后，其余端都应移除卡片。

`text.delta` 只更新当轮草稿。以已提交的 `message` 为准，结束或停止时清空草稿。网盘条目变更时 `drive.changed` 的 `data.path` 指向需要刷新的上级目录。新建本机会话前，模型和预设目录可使用 `?mode=local`。

从 0.12.0-alpha.14 起，用户消息额外返回 `userMessages: [{id, text, attachments}]`。同一条输入在排队和正式进入对话时使用同一个原生消息 ID，App 按会话和 ID 合并。不同 ID 的输入即使文字相同也分别展示。旧历史缺少 ID 时仍可使用原有事件投影。

从 0.12.0-alpha.17 起，共享会话列表项和 SSE 的 `status` 事件可带 `handoffTarget`。来源端交出执行权、目标端尚未接手时，值为 `local` 或 `cloud`，界面显示「等待本机接手」或「等待云端接手」。目标端取得执行权后该字段变为 `null`，`running` 给出实际执行端。旧服务器可以省略此字段。Agent 间传递的剩余任务说明属于内部消息，手机端按既有消息来源规则显示用户输入和助手回复。
