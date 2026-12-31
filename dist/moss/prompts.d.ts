/**
 * MOSS 文本模型（nex-n2.6）提示词草案：播报去重/压缩与“说了没做”看门狗复核。
 *
 * 状态：尚未接入。本文件只导出常量，不被任何运行路径 import。计划中的接法：
 *   1. 用 `src/moss/chat.ts` 的
 *      `complete({ json: true, reasoningEffort: 'low', maxTokens: 1024 })`
 *      调用（模型 nex-n2.6，OpenAI 兼容 chat/completions，服务端固定
 *      `thinking:{type:'enabled'}`、`response_format:{type:'json_object'}`）。
 *   2. 把对应 `*_SYSTEM_PROMPT` 作为 system 消息（它已经内嵌输入/输出结构、
 *      代码不变量、共用安全说明和示例），把输入 JSON 作为一条 user 消息。
 *   3. 超时 / 网络失败 / 解析失败 / 空内容 → 回退确定性路径：
 *      - 去重/压缩会话：直接发送 newText.text 原文（不去重、不总结）；
 *      - 看门狗会话：沿用现有确定性看门狗逻辑（不使用模型输出）。
 *
 * 两个会话互相独立，调用时不得把一方的上下文带进另一方：
 *   - 去重/压缩：只带同一任务的 final/progress/waiting 历史 + 新文本
 *     （+ 可选、接入方会提供的最近几句口播）。
 *   - 看门狗：只带 MOSS 与用户对话的最近 5 轮 + 插件生成的动作清单。
 *
 * 编辑说明：所有对外文案都是本文件内的字符串常量，没有模板引擎；直接改中文即可。
 * 每条规则都写了理由，方便整条删除或改写。提示词里的硬不变量即使被删掉，
 * 代码仍会校验；不通过一律走上面的回退路径。
 */
/**
 * 两个会话共用的安全说明（已嵌入下面两个 `*_SYSTEM_PROMPT`）。
 * 用途：把用户语音、工具输出、回执/标题等输入降级为“数据”，降低提示注入风险。
 * 调用方会怎么用：已随 system 提示词一起发送，无需单独发送；若想拆成独立消息可自行移出。
 * 用户可改哪里：直接改下面的条目；两个会话会同时生效。
 */
export declare const LLM_UNTRUSTED_INPUT_NOTE: string;
/**
 * 去重/压缩会话的输入结构说明（已嵌入 `PREVOICE_SYSTEM_PROMPT` 的【输入结构】）。
 * 用途：告诉模型输入 JSON 每个字段的含义，以及它能看到/不能看到的上下文边界。
 * 调用方会怎么用：作为提示词的一部分；实际发送时把真实输入 JSON 作为 user 消息。
 * 用户可改哪里：字段增删改后，记得同步改接入方拼装输入 JSON 的代码。
 * 注意：`recentSpoken` 是可选的——接入方会提供最近几句口播；不提供时模型会忽略。
 */
export declare const PREVOICE_INPUT_SHAPE: string;
/**
 * 去重/压缩会话的输出结构说明（已嵌入 `PREVOICE_SYSTEM_PROMPT` 的【输出格式】）。
 * 用途：约束模型只输出一个 JSON 对象及其三个字段。
 * 调用方会怎么用：作为提示词的一部分；代码解析返回的 content 后按 decision 分支处理。
 * 用户可改哪里：若增删 decision 或 reasonCode，需同步改接入方解析与校验代码。
 */
export declare const PREVOICE_OUTPUT_SHAPE: string;
/**
 * 代码后校验清单（同时嵌入 `PREVOICE_SYSTEM_PROMPT` 的【代码后校验】）。
 * 用途：把硬不变量告诉模型，让它配合；这些不变量最终由接入方代码强制执行。
 * 调用方会怎么用：代码按此清单校验模型输出，任一不通过即回退原文；本常量只作文档/提示词。
 * 用户可改哪里：提示词文字可改；真正生效的硬不变量在接入方校验代码里，改这里不会改变代码行为。
 */
export declare const PREVOICE_CODE_INVARIANTS: string;
/**
 * 去重/压缩会话的 3 个示例（已嵌入 `PREVOICE_SYSTEM_PROMPT` 的【示例】）：
 * 进度重复 → dedup；长回执 → summarize；有新信息 → pass。
 * 用途：用少量对照例子固定判断口径。
 * 调用方会怎么用：随 system 提示词发送；若想改成真正的 few-shot 多轮消息，可拆出本常量自行组装。
 * 用户可改哪里：直接改下面的示例对象（title/input/output/note 都是可读文本或 JSON）。
 * 注意：示例 2 的长回执只展示了关键部分并已标注“省略”，真实输入必须超过 2000 码点；
 *       若你希望示例本身也超过 2000 码点，直接把 newText.text 补成完整长文即可。
 */
export declare const PREVOICE_FEW_SHOTS: string;
/**
 * 去重/压缩会话的 system 提示词（已内嵌输入/输出结构、代码不变量、共用安全说明与 3 个示例）。
 * 用途：让模型在“原样通过 / 丢弃重复 / 压缩长回执”之间做出一个决定。
 * 调用方会怎么用：作为唯一 system 消息；真实输入 JSON 作为 user 消息；解析返回 JSON 的 decision。
 *   成功后的落地：pass → 发送 newText.text 原文；dedup → 不播；summarize → 发送 text（必要时由代码
 *   追加“完整结果在目标会话《…》里”）。超时/解析失败/空内容/校验失败 → 发送原文。
 * 用户可改哪里：直接改下面数组里的规则条目；结构/不变量/示例分别改上面的独立常量，会自动带入。
 *   若想精简 prompt，可整段删掉【可选：recentSpoken】【示例】等段落。
 */
export declare const PREVOICE_SYSTEM_PROMPT: string;
/**
 * 看门狗会话的输入结构说明（已嵌入 `WATCHDOG_SYSTEM_PROMPT` 的【输入结构】）。
 * 用途：说明 candidate / lastTurns / actions / now 各自是什么，以及动作清单才是事实来源。
 * 调用方会怎么用：实际发送时把真实输入 JSON 作为 user 消息；本常量仅随提示词给出。
 * 用户可改哪里：字段增删改后，记得同步改接入方拼装输入 JSON 的代码。
 * 注意：requiredCount / detectedCount 只是规则线索（件数与已检测到的动作数），具体结构由接入方决定，事实以 actions 为准。
 */
export declare const WATCHDOG_INPUT_SHAPE: string;
/**
 * 看门狗会话的输出结构说明（已嵌入 `WATCHDOG_SYSTEM_PROMPT` 的【输出格式】）。
 * 用途：约束模型只输出一个 JSON 对象及 remind / reasonCode / factLine。
 * 调用方会怎么用：代码解析后结合 candidate.strict 与 WATCHDOG_DECISION_RULES 再核对一次。
 * 用户可改哪里：增删枚举值需同步改接入方解析、校验与决策代码。
 */
export declare const WATCHDOG_OUTPUT_SHAPE: string;
/**
 * 看门狗会话的 strict 判定阈值（已嵌入 `WATCHDOG_SYSTEM_PROMPT`，接入方代码也按它再核对一次）。
 * 用途：规定 strict 命中与宽松命中时，模型输出如何被采纳/否决。
 * 调用方会怎么用：解析模型 JSON 后按本常量描述的策略执行；模型输出本身也要遵循它。
 * 用户可改哪里：直接改下面三条；如需改变代码行为，接入方实现也必须同步修改。
 */
export declare const WATCHDOG_DECISION_RULES: string;
/**
 * 看门狗会话的 5 个示例（已嵌入 `WATCHDOG_SYSTEM_PROMPT` 的【示例】）：
 * ① 用户要求“让后台整理会议纪要”、助手承诺让后端整理但无委派记录 → remind；
 * ②“我这就设上提醒”且清单为空 → 平台自带工具能力，不在清单里，不 remind；
 * ③“我帮您查一下”后有直供工具调用 → 不 remind；
 * ④ 用户说“算了先别弄了” → 不 remind；⑤“两件事一起交给后端”只建了一个任务 → remind。
 * 用途：固定“敢否决”的偏置和 factLine 的写法。
 * 调用方会怎么用：随 system 提示词发送；若想改成真正的 few-shot 多轮消息，可拆出本常量自行组装。
 * 用户可改哪里：直接改下面的示例对象（title/input/output/note）。
 */
export declare const WATCHDOG_FEW_SHOTS: string;
/**
 * 看门狗会话的 system 提示词（已内嵌判定阈值、输入/输出结构、共用安全说明与 5 个示例）。
 * 用途：复核助手是否“说了要做却没做”，输出是否提醒用户以及一句含事实的 factLine。
 * 调用方会怎么用：作为唯一 system 消息；真实输入 JSON 作为 user 消息；解析 remind/reasonCode/factLine，
 *   再按 WATCHDOG_DECISION_RULES 套用 strict 阈值并校验 factLine（≤120 码点、数字均来自 actions）。
 *   超时/解析失败/空内容 → 回退确定性看门狗路径，不使用模型输出。
 * 用户可改哪里：直接改下面数组里的规则条目；判定阈值改 WATCHDOG_DECISION_RULES，
 *   结构改 WATCHDOG_INPUT_SHAPE / WATCHDOG_OUTPUT_SHAPE，示例改 WATCHDOG_FEW_SHOTS，会自动带入。
 */
export declare const WATCHDOG_SYSTEM_PROMPT: string;
