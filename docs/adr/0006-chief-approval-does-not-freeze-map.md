---
status: accepted
---

# Chief 审批批准请求，不冻结 Map 定义

## 背景

chief 的 `chief_delegate` 在审批前会 prepare 一次，返回预览和一份完整 Map 定义。当前实现把这份定义存进审批记录，审批通过后再复制进 invocation。审批页只需要 Map 暴露的输入 schema 与当前参数；完整定义既没有被操作员审阅，又在同一个 durable 文档里与 invocation 重复。

领域词汇已经区分“审批请求”与“Map invocation”。Frozen Map definition 指 invocation 开始时选定的执行定义；把冻结提前到审批，会让审批与 Map 内部节点耦合。

这里有一个真实取舍：审批时冻结定义能保证“批准什么就执行什么”，但代价是审批持有 Map 内部副本，并在 Map 改动后拒绝或执行旧内容；审批只批准请求则让 Map 变更在委派时生效，代价是预览与执行之间可能漂移。

## 决定

- chief Map 委派的审批批准的是请求：Bot、zone、manager Task、业务输入、命名参数、文件绑定与公开输出规则。审批不批准 Map 的内部节点。
- 顺序固定为：读取 Map 暴露的输入 schema、填入参数、写入 pi-durable 审批记录、用户审批、审批通过后的预启动、校验通过后发起真实流程。审批前不创建 Run 目录，也不冻结定义。
- 审批计划只保存展示摘要、Map 暴露的输入 schema 和当前命名参数；审批记录仍保存本次工具参数（请求）。不保存完整定义，也不保存解析后的 manager 配置。
- `delegate` 在创建 invocation 前重新 prepare：读取当前 Map、解析当前 manager、校验参数，然后才创建 invocation。复用现有 prepare 路径，只改变调用时机，不新增读取或校验逻辑。
- invocation 创建时冻结定义；恢复已有 invocation 只读 durable 文档，不回读来源文件。
- 重放先查已有 invocation，命中则不再 prepare。
- 当前 Map 不再接受已批准参数或 Map 不可用时，委派失败，操作员调整后重新委派；不保存内容哈希或定义副本去预检测。
- 审批编辑只限命名参数值；同一审批的重放绑定首次批准的值。

## 后果

- 审批页无法发现 Map 在预览与委派之间被修改；执行的是委派时的当前 Map。
- Map 在审批后被修改或删除会变成启动失败，而不是执行旧内容。
- 审批文档不再持有第二份完整定义；invocation 是唯一所有者。
- 审批里的输入 schema 是表单契约，不是执行契约；执行边界按当前 Map 重新校验。
