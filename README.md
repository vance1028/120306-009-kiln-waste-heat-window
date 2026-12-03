# 中试小窑的余热烘箱接入和保温阶段续作

## 现场资料

heat 的 common 是共管观察，directional 记录入或出；valves 的 applied 只来自现场确认。batches 的 mode=continuous 指连续不可用两热段相加，interruptible 可按资料累积。schedules 给供方自用保留。

availability 给独立热源能实际提供的用途，local=Y 表明无共享管依赖。原保温单在真实验证结果不足时可主动申请完整重做，已发生的独立预热仍有可见凭据。工序可计时窗为左闭右开。

保温需要完整的合格时段。可补证的缺口暂时待核；检测证实低于该阶段的 minimum 时，连续段到此结束，恢复后重新计连续时间。

## 终端联调

使用 Node.js 24。现场资料为合成数据，多个本机设备进程可用不同的 JSON 来件运行。默认端口由系统分配，启动时输出 port，可在资料路径后另传端口。

    node tools/device.mjs inputs.json
    npm test

以 GET /feed 读取来件，stream 是文件的顶层数组名。offset 表示已读条数，limit 表示本页上限，本机返回 stream、records、next、end。重复读取同一偏移会得到相同来件，偏移不代表业务时刻或设备序号。

向 POST /inbox 发送包含 id、payload 的 JSON 对象，可看到程序原样记录所收到的来件，并返回 HTTP 202 和同一 id。收讫只证明报文进入设备端，业务动作与外部物证由对应的来件确认。

---

# 工位接续服务（本仓库新增）

在上述合成设备来件协议之上，新增零依赖 Node.js（>=24）本地服务 `src/` 与终端 `tools/ops.mjs`、HTTP 服务 `tools/service.mjs`、带断言的全规则演练 `tools/demo.mjs`。只使用合成管路与热采样，不接真实硬件。

## 1. 要解决的判定

- 共管老仪表的 `heat.kind=common`（按共管给温区）**只证明共管升温**，不能同时给 X、Y 两个租户确认“已得到热”。
- 新仪表 `heat.kind=directional` 按箱报告 `direction=in/out`：`in` 是入箱正向物证，`out` 是热量回流。
- 实际换向必须**两类证据分别成立**：`valves.kind=applied` 的现场阀位指向该箱 **且** 该箱入口有同向 `in` 采样（且水平达到该阶段 minimum）。`valves.kind=accepted` 只是换源命令受理/回执，与中心计划、inbox 收讫一样，**不能**充当阀位或提高可供量。
- 可供余热 = 窑炉**实际供应采样** − `schedules.kind=retained` 中供方留给下一次中试的保留；`kind=plan` 计划只展示、不入账。
- 批次工艺段：`continuous`（已开始的连续保温，需要完整合格时段，合格时间不能靠两段拼接）与 `interruptible`（可中断预热，合格时长按资料跨缺口累积）。
- 已进入保温的批次：
  - 短时证据未知（设备断连/无采样，缺口短于宽限 `grace`，默认 3 节拍）→ 段置 `pending_verification`（待核），已合格时长保留、不判失败；晚来采样按其自身 `span`/`box` 归位补证后可闭合。
  - 经入口实测**证实低于该阶段 minimum** → 当前连续段在测点终止（`failed_below_min`），恢复后重新计连续时间，由值班员办接续/补做，生成新尝试段。
  - 入口 `out` 回流 → 该时段不计入箱得热，连续段按 `failed_backflow` 终止；解释始终按来件自身业务时刻与箱号。
- 已经 `completed` 的独立段（含前一阶段、前一次尝试、另一箱的段）是不可变账本记录，不因其他段失败而消失。
- 共管不足时的分配：已开始连续保温的箱为 `protected-waste` 优先保障；另一箱用 `availability.local=true` 且 `allowed` 含该阶段的**本箱独立热源**做 `interruptible-independent` 预热。余热再次送出时值班员可办一箱接续、另一箱独立预热；接续动作只登记服务，交付仍由证据对账产生，绝不拿未知共管量覆盖已开始保温。
- 使用者可申请后半阶段：返回前序段是否可计、每条实际温度来自哪台仪表（新入箱仪表 id/boot/实测值/区间；共管老温区仅列管背景）、以及按实际供应扣保留算出的下次窗口（计划单列）。

## 2. 目录

```
src/time.mjs           半开区间/断点切分等纯时间工具
src/store.mjs          MemoryStore 与 JSONL 事件日志（稳定 id 幂等、重启重放）
src/engine.mjs         纯评估引擎：事实归一、双确认、段账本、仲裁、窗口、归因、告警
src/service.mjs        HeatService 用例编排 + inputs.json 流映射 + 对账落账
src/device-client.mjs  /feed 分页/游标续读与 /inbox 收讫客户端
src/http.mjs           本地 HTTP API（与 CLI 共用 HeatService）
src/format.mjs         中文终端报告格式化
src/cli-args.mjs       参数解析
tools/device.mjs       既有合成设备来件服务（未改协议）
tools/ops.mjs          本地终端：分别录入窑炉/阀位/温区/物料 + 全部办理命令 + repl
tools/service.mjs       工位接续 HTTP 服务入口（启动打印 {"port":...}）
tools/demo.mjs         两阶段合成演练 + node:assert 全规则验收（末行 DEMO_RESULT）
test/                  device.test.mjs（既有）+ engine-rules / persistence / e2e
```

## 3. 快速运行

```bash
npm test            # 19 个测试：既有设备协议 + 引擎规则 + 持久化重启 + 子进程 E2E
npm run demo        # 跑 inputs.json 制约场景与完整值班叙事，断言失败会非零退出
```

手工联调（三个本机进程，全部合成数据）：

```bash
# 终端 A：合成设备来件服务（资料包可换成任意同构 JSON）
node tools/device.mjs inputs.json 43123

# 终端 B：工位接续服务（默认端口 0，启动行给出 port）
node tools/service.mjs --data .data/service --port 0

# 终端 C：用本地终端把设备流拉入事件库（游标保存在 --data/feed-cursors.json）
node tools/ops.mjs --data .data/ops pull --device-url http://127.0.0.1:43123
node tools/ops.mjs --data .data/ops ingest --file inputs.json   # 或直接整包导入
node tools/ops.mjs --data .data/ops report                      # 中文对账报告
node tools/ops.mjs --data .data/ops services                    # 服务办理/交付台账
```

也可以不启动 HTTP 服务，`ops` 默认直接打开 `--data` 下的 JSONL 事件库；加 `--url http://127.0.0.1:<port>` 则改为远程模式。交互终端：`node tools/ops.mjs repl`。

## 4. 终端录入与办理（时间为合成节拍，区间 `start,end` 左闭右开）

```bash
D=.data/demo
# 新热利用申请：X 箱 M 批次，连续保温下限 5、需合格 12 拍；另设后半阶段需 6 拍
node tools/ops.mjs --data $D apply --box X --batch M --mode continuous --minimum 5 \
  --profile '[{"key":"holding","mode":"continuous","minimum":5,"required":12},
              {"key":"second_half","mode":"continuous","minimum":5,"required":6}]' --at 0 --service-id svc-apply-x
# Y 箱 N 批次：可中断预热，下限 4、累计 10 拍；登记本箱独立热源（local）
node tools/ops.mjs --data $D apply --box Y --batch N --mode interruptible --minimum 4 --required 10 --at 0
node tools/ops.mjs --data $D availability --id ind-Y --box Y --allowed preheat --units 4 --local

# 窑炉试验起停与“实际供应采样”（只有它 + 保留决定可供量）
node tools/ops.mjs --data $D trial-start --trial K1 --furnace K --at 0
node tools/ops.mjs --data $D kiln-supply --id ks1 --at 2 --units 20 --trial K1
node tools/ops.mjs --data $D schedule --id ret-k --at 10 --kind retained --furnace K --units 4
node tools/ops.mjs --data $D schedule --id plan-k --at 20 --kind plan --units 18   # 计划，不计可供

# 分别录入四类现场数据
node tools/ops.mjs --data $D material --batch M --kind loaded --at 1              # 实际物料进箱
node tools/ops.mjs --data $D valve --box X --at 2 --kind applied --id vx1          # 阀位现场确认
node tools/ops.mjs --data $D valve --box X --at 8 --kind accepted --id v-ack       # 命令回执（不算阀位）
node tools/ops.mjs --data $D zone --group P --span 2,12 --units 9 --boot old-a   # 老仪表共管温区
node tools/ops.mjs --data $D inlet --box X --span 2,10 --dir in --units 6 --boot new-x
node tools/ops.mjs --data $D inlet --box Y --span 9,13 --dir out --units 3 --boot new-y
node tools/ops.mjs --data $D device --device inlet-x --status offline --at 11
node tools/ops.mjs --data $D device --device inlet-x --status reconnect --at 12

# 值班办理：一箱接续（受保护保温）、另一箱独立热源预热、后半阶段申请、补做
node tools/ops.mjs --data $D continue --batch M --box X --stage holding --source waste --at 1 --service-id svc-x-hold
node tools/ops.mjs --data $D preheat  --batch N --box Y --at 3 --service-id svc-y-pre
node tools/ops.mjs --data $D second-half --batch M --stage second_half --at 14 --service-id svc-x-sh
node tools/ops.mjs --data $D continue --batch M --stage second_half --at 15 --link svc-x-sh --service-id svc-x-sh-run
node tools/ops.mjs --data $D makeup --batch M --stage second_half --at 19 --link svc-x-sh --reason '证实低于下限，重新计连续时间' --service-id svc-x-mk

node tools/ops.mjs --data $D reconcile                 # 全量对账并幂等落“服务交付”账
node tools/ops.mjs --data $D report --at 11            # 按业务时刻回看（含当时可见性之外的全事件）
node tools/ops.mjs --data $D services --json          # 服务台账；重启后仍可查
node tools/ops.mjs --data $D segments --batch M
node tools/ops.mjs --data $D windows --minimum 5
```

所有命令加 `--json` 输出机器可读结果；写操作带稳定 `--service-id`/`--id` 时重复提交幂等。

## 5. HTTP API（`tools/service.mjs`）

`GET /api/health|overview|report|services|devices|segments|windows`、`GET /text/report|services`（中文文本）；
`POST /api/apply|trial/start|trial/stop|continue|preheat|second-half|makeup|reconcile|ingest`、
`POST /api/record/:kind`，其中 `:kind` ∈ `kiln-supply|schedule|valve|zone|inlet|material|availability|device|delivery`。
POST 成功后自动对账并把完成的服务幂等写入事件日志；`/api/reconcile` 可带 `{at, untilSeq}` 做回看对账。

## 6. 持久化与重连

- 每个数据目录一个 `events.jsonl`：事件含单调 `seq`、接收墙钟 `ts`、业务时间 `at/span`、稳定 `id`；同一 id 追加去重。
- 评估是纯函数：重放全部事件即可复原事实、段状态、服务台账与交付证明；服务进程重启或设备重连后，`services` 仍能指出每次完成的服务及其 `segmentId`、完成时刻、温度凭据。
- 设备侧游标保存在 `feed-cursors.json`；`/feed` 偏移是已读条数而非业务时刻，晚来采样的业务区间由引擎按时间归位。

## 7. 与 `inputs.json` 对应的预期结论（`npm run demo` 阶段一自动断言）

- 共管 P：晚来的 `h4 [1,4)` 与 `h1 [4,9)` 合并为 `[1,9)`；共管温区不确认任何箱。
- X/M：`h2` 入口 `in [7,10) u6` 但无指向 X 的 `applied` 阀位 → `FORWARD_INLET_WITHOUT_VALVE`，M 连续段保持待证。
- Y/N：`v1 accepted@8` 不计阀位；`v2 applied@12` 指向 Y，但 `h3` 入口 `out [9,13)` 为回流 → 双确认失败，N 预热段 `failed_backflow`。
- `schedules` 的 retained@10/u4 与 `availability` 的 independent-Y（local，仅 preheat）均进入仲裁与窗口计算。

