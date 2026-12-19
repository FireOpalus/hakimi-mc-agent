# hakimi-mc-agent

哈基米 Minecraft 第 0 层独立躯干侧车（纯 JavaScript / Node 22 + Mineflayer），部署于境内节点并通过私网 WebSocket（默认端口 `8791`）与 `node_agent` / 境外 `hakimi-surf` 桥接通信。

## 核心职责（0-Token 底层能力）

- **状态感知**：规范 item ID 背包快照（不透传铁砧 NBT）、装备槽、饱食/安全食物统计、昼夜时段、周边资源与实体（未激怒末影人标为 `enderman(neutral)`）。
- **生存反射**：自动吃安全食物（拒绝 6 种有毒食物）、自动穿戴最优护甲/武器/盾牌、副手举盾防远程怪、自动插火把、落水浮水与岩浆火焰规避。
- **零拆家动作与筹料合成**：防拆家寻路（`canDig=false`）、卡死自然脱困（清树叶/浅坑刻台阶/石坑安全垫脚）、不可达坐标 TTL 黑名单、`mc.acquire` 0-Token 递归筹料合成链、2×2/3×3 合成、熔炉烧炼、受控打猎/过夜/箱子存取/白名单放置/递物/夜间掩体与贴身护卫。
- **边界与安全**：Bearer Token 鉴权、严格 JSON 校验、256 KiB 帧限制、禁止公屏 `/` 指令、禁止外部覆盖目标服地址。

## 本地配置与测试

```bash
cp .env.mc.example .env.mc
chmod 600 .env.mc

npm ci --ignore-scripts --no-audit --no-fund
npm test
```

## v3 自主生存联调

在 `hakimi-mc-agent` 与 `hakimi-surf` 两个仓库使用配套版本。MC 客户端执行动作并核实结果，Surf 的 `plugins/minecraft/play_brain_tasks.py` 根据实测状态每轮只选一个动作。单人主世界、避险模式、具备完整背包快照时，可以离线完成备粮、建营、制作工具和返营。玩家手动指定的任务优先，紧急求生仍可中断。`stop` 或玩家要求原地等候会暂停自主行动，`resume` 恢复。

### 深洞脱困

- 快照用 `pickaxe_uses` 表示所有镐的剩余耐久总和，0 表示没有可用耐久，`null` 表示无法测量。`exit_terrain` 是附近 3 × 3 × 5 格的方块名称摘要，供控制器判断受阻后地形是否变化。
- 自主下矿前先检查返程工具、照明和口粮。深洞受困时，先用 `walk_only` 尝试沿旧路返回，有材料就补镐。仍无法出去时，`mine` 的 `staircase` 模式配合 `escape_only=true` 每次最多上升一层。每次开挖前复核天然方块、落脚点、建筑、液体和重力方块。缺镐时徒手挖石只为通行，入包量单独核算。
- 连续两次上行受阻后只再尝试一次短距离步行。仍受阻时等待位置、地形或补给变化。白天回到地面缺木材时，可用自带的橡树苗和骨粉应急，最终以背包里实际拿到的工具为准。
- 可选的 `MC_RECOVERY_DIR` 应指向仅运行用户可写的持久目录，未设置时只在进程内保留记录。每个服务器、端口和角色最多保留 64 条已确认的直立火把记录，有效期 24 小时。脱困前复核火把种类和底座，仅忽略这支火把带来的邻近建筑提示，火把和底座均保留。换世界时应使用新的空目录。

### 读取执行结果

- `accepted` 表示客户端接受请求。`outcome=completed` 与 `ok=true` 代表本次目标达成，只有达成的动作才可能产生 `mc_goal_completed`。
- `progressed` 表示完成了一部分。采集分别报告实际挖掉的方块数 `dug_count` 和入包数 `collected_count`。上行阶梯按真实落脚点计算步数。
- `blocked` 表示没有达成目标且没有可确认的进展。Surf 在同维度、距原点不足 8 格的区域内，5 分钟内连续两次受阻就改选动作。玩家直接发出的指令不受此限制。
- `interrupted` 保留中断原因和已确认的进度。遇险先脱离威胁，死亡后按营地锚点返程，再按当前背包重新检查缺口。
- `drop_junk` 会等待可重新拾取的时间过去，再按背包净减少量统计。空间不足或物品弹回时报告 `no_clear_toss` 或 `junk_recollected`，由控制器延后重试。
- `inventory_counts` 补充最多 36 种物品的数量，模型上下文仍用精简的 `inventory_summary`。`pending_smelt` 仅报告当前连接已确认装入的自主炉料。缺燃料时可先制作木板，再用 `resume_only=true` 收取原炉，禁止改用邻炉或重复装料。客户端重连、炉子被移除或 15 分钟过期后不再自动认领。

### 离线复现

在 MC 仓库用 Node 22 运行。每个物品的每一局都从空背包和新世界开始，第二条命令允许在有进展时沿用同一个世界，最多执行三次。

```bash
node test/sim/cold_start.mjs 128 30000
node test/sim/cold_start.mjs 128 9000 3
# 逐次记录种子、真实持有数量、已执行步骤、失败原因和保护检查
node test/sim/cold_start.mjs 128 9000 3 --trace > /tmp/mc-cold-start.jsonl
# 新的一组种子，交替在资源稀缺地图和程序生成地图上抽取出生点
node test/sim/cold_start.mjs 128 30000 --random-spawn --trace > /tmp/mc-random.jsonl
```

随机组在 X、Z 各 ±16 格内抽取离中心至少 5 格的可站立草地，不按资源或路径筛选。两个物品复用相同的种子和出生点，每次重建地图并清空背包。对照旧版时，把同一份 `test/sim/cold_start.mjs` 放入 `bea3275` 的独立副本并在命令末尾加 `--legacy`，只执行单次。旧版的 `ok=true, partial=true` 归为部分进展。按种子、预设、场景、出生点和物品配对比较 `owned`，以实有物品核对回执。脚本会在石镐达成率低于 90%、铁镐低于 80%、误拆保护块、死亡、模拟错误或虚假完成时以非零状态退出。

在相邻的 Surf 仓库运行本地 WebSocket 联测。慢速用例使用每件约 10 秒的熔炉和武器自身的攻击冷却。

```bash
cd ../hakimi-surf
uv run python -m pytest -q tests/mc_sim/test_survival_tasks.py
MC_SIM_PACED=1 uv run python -m pytest -q 'tests/mc_sim/test_survival_tasks.py::test_survive_three_days_without_a_model[11]'
```

采集矩阵轮换稀缺资源、地表矿脉、偏移出生点、受保护建筑、埋藏矿脉和水塘场景，默认加速熔炼。三日测试逐刻推进白天，用床跳夜，每天注入饥饿和伤害，另测无床过夜、重伤躲避苦力怕后天亮进食和死亡返营。模拟器不完整复现自然饥饿、怪物生成、服务器插件和网络延迟。通过这些测试不能推算实服存活率。

## 构建镜像

```bash
docker build -t hakimi-mc-agent:latest .
```
