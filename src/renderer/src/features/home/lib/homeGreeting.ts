import type { HomeWeatherCondition } from '../../../../../shared/homeWeatherTypes'
import { getUiLanguage, type UiLanguage } from '../../../lib/i18n'
import type { HomeCelestialState } from './homeCelestial'
import type { HomeRecentWorkItem } from './homeOverview'

export type HomePersonaArchetype =
  'concise' | 'reviewer' | 'mentor' | 'academic' | 'playful' | 'custom' | 'none'

export type HomeBehaviorSignal =
  'needs_attention' | 'active_work' | 'deep_night_builder' | 'returning_builder' | 'none'

export type HomeGreetingSource = 'behavior' | 'persona' | 'poetry'

export interface HomeGreetingContext {
  language?: UiLanguage
  personaMarkdown?: string | null
  recentWork?: readonly HomeRecentWorkItem[]
  /** Deterministic index for rotating candidate greetings/poems (e.g., 2-hour slot). */
  rotationSeed?: number
}

export interface HomeGreeting {
  key: string
  source: HomeGreetingSource
  persona: HomePersonaArchetype
  behavior: HomeBehaviorSignal
  title: string
  subtitle: string
}

interface GreetingCandidate {
  id: string
  title: string
  subtitle: string
}

type GreetingTemplateFn = (focus: string, cue: string) => GreetingCandidate

const PERSONA_RULES: ReadonlyArray<{ archetype: HomePersonaArchetype; pattern: RegExp }> = [
  {
    archetype: 'reviewer',
    pattern: /严谨审稿|审稿人|批判性|方法学|rigorous|reviewer|critical|methodological/iu
  },
  {
    archetype: 'academic',
    pattern: /双语学术|学术写作|论文|academic|scholarly|scientific clarity|manuscript/iu
  },
  {
    archetype: 'mentor',
    pattern: /科研导师|耐心|启发|温柔|温暖|mentor|patient|encouraging|warm/iu
  },
  {
    archetype: 'playful',
    pattern: /幽默|风趣|俏皮|轻松|吐槽|playful|witty|humorous|lighthearted|banter/iu
  },
  {
    archetype: 'concise',
    pattern: /极简高效|务实|去客套|直接|concise|pragmatic|direct|skip filler/iu
  }
]

/** Independent Chinese classical philosophical verses (not translations of English poems). */
const ZH_PHILOSOPHICAL_POETRY: readonly GreetingCandidate[] = [
  {
    id: 'poetry_zh_wangwei',
    title: '行到水穷处，坐看云起时',
    subtitle: '王维《终南别业》 · 峰回路转处，常有新思路'
  },
  {
    id: 'poetry_zh_zhuxi',
    title: '问渠那得清如许，为有源头活水来',
    subtitle: '朱熹《观书有感》 · 保持好奇，思绪自会常新'
  },
  {
    id: 'poetry_zh_wanganshi',
    title: '不畏浮云遮望眼，自缘身在最高层',
    subtitle: '王安石《登飞来峰》 · 退一步看全局，答案常在眼前'
  },
  {
    id: 'poetry_zh_chenghao',
    title: '万物静观皆自得，四时佳兴与人同',
    subtitle: '程颢《秋日偶成》 · 沉心片刻，细处自有风景'
  },
  {
    id: 'poetry_zh_sushi',
    title: '且将新火试新茶，诗酒趁年华',
    subtitle: '苏轼《望江南》 · 趁此刻兴致正好，起手一件新事'
  },
  {
    id: 'poetry_zh_lunyu',
    title: '知者乐水，仁者乐山',
    subtitle: '《论语·雍也》 · 动静之间，皆可成章'
  }
]

/** Independent English philosophical poems & verses (not translations of Chinese poems). */
const EN_PHILOSOPHICAL_POETRY: readonly GreetingCandidate[] = [
  {
    id: 'poetry_en_oliver',
    title: 'Tell me, what is it you plan to do?',
    subtitle: 'Mary Oliver, “The Summer Day” · One wild and precious hour starts here.'
  },
  {
    id: 'poetry_en_blake',
    title: 'To see a world in a grain of sand',
    subtitle: 'William Blake · Small details often hold the whole pattern.'
  },
  {
    id: 'poetry_en_eliot',
    title: 'We shall not cease from exploration',
    subtitle: 'T. S. Eliot, “Little Gidding” · Every question brings us back with clearer eyes.'
  },
  {
    id: 'poetry_en_dickinson',
    title: 'Dwell in possibility',
    subtitle: 'Emily Dickinson · A wider window than prose, open to what comes next.'
  },
  {
    id: 'poetry_en_frost',
    title: 'Two roads diverged in a wood',
    subtitle: 'Robert Frost · Pick a path and see where the thought leads.'
  },
  {
    id: 'poetry_en_longfellow',
    title: 'Still achieving, still pursuing',
    subtitle: 'Henry Wadsworth Longfellow · Steady craft outlasts haste.'
  }
]

const ZH_PERSONA_GREETINGS: Record<
  Exclude<HomePersonaArchetype, 'none'>,
  readonly GreetingCandidate[]
> = {
  concise: [
    {
      id: 'persona_zh_concise_1',
      title: '说目标，直接开工',
      subtitle: '省去客套，给我问题、约束或代码，先给结论再拆步骤。'
    },
    {
      id: 'persona_zh_concise_2',
      title: '下一个要攻克什么？',
      subtitle: '把任务丢进来，我们按最短路径推进。'
    }
  ],
  reviewer: [
    {
      id: 'persona_zh_reviewer_1',
      title: '今天验证哪条假设？',
      subtitle: '数据、方法或草稿都可以发来，我们先把薄弱环节找出来。'
    },
    {
      id: 'persona_zh_reviewer_2',
      title: '先看证据，再下结论',
      subtitle: '样本、对照、边界条件——把关键问题摆上桌面逐一推敲。'
    }
  ],
  mentor: [
    {
      id: 'persona_zh_mentor_1',
      title: '想从哪个问题聊起？',
      subtitle: '哪怕只有一个模糊的念头，也可以由浅入深一起理清楚。'
    },
    {
      id: 'persona_zh_mentor_2',
      title: '慢慢来，一步步拆开看',
      subtitle: '先抓住核心直觉，再把细节和下一步稳稳落下来。'
    }
  ],
  academic: [
    {
      id: 'persona_zh_academic_1',
      title: '今日落笔，从何处起题？',
      subtitle: '文献梳理、论证打磨或双语润色，让每一句都立得住。'
    },
    {
      id: 'persona_zh_academic_2',
      title: '清晰的问题，是好研究的起点',
      subtitle: '背景、方法、发现与局限——我们按严谨脉络逐段展开。'
    }
  ],
  playful: [
    {
      id: 'persona_zh_playful_1',
      title: '灵感上线，今天折腾点什么？',
      subtitle: '正经难题或天马行空的脑洞都接单，先扔过来看看。'
    },
    {
      id: 'persona_zh_playful_2',
      title: '准备就绪，随时开整',
      subtitle: '复杂的事交给我拆，好玩的部分留给你决定。'
    }
  ],
  custom: [
    {
      id: 'persona_zh_custom_1',
      title: '按你的节奏，随时开始',
      subtitle: '已切到你偏好的协作风格，直接说出接下来的想法。'
    }
  ]
}

const EN_PERSONA_GREETINGS: Record<
  Exclude<HomePersonaArchetype, 'none'>,
  readonly GreetingCandidate[]
> = {
  concise: [
    {
      id: 'persona_en_concise_1',
      title: 'State the goal — let’s ship',
      subtitle: 'No filler. Drop the constraint, bug, or task and we’ll take the shortest path.'
    },
    {
      id: 'persona_en_concise_2',
      title: 'What are we solving next?',
      subtitle: 'Direct takeaways first, concrete steps right behind.'
    }
  ],
  reviewer: [
    {
      id: 'persona_en_reviewer_1',
      title: 'Which hypothesis are we stress-testing?',
      subtitle: 'Bring a dataset, draft, or claim — we’ll separate solid evidence from noise.'
    },
    {
      id: 'persona_en_reviewer_2',
      title: 'Evidence first, conclusions second',
      subtitle: 'Let’s check assumptions, controls, and edge cases before committing.'
    }
  ],
  mentor: [
    {
      id: 'persona_en_mentor_1',
      title: 'What shall we unpack together?',
      subtitle: 'Even a half-formed question is a great place to start.'
    },
    {
      id: 'persona_en_mentor_2',
      title: 'One clear step at a time',
      subtitle: 'Intuition first, formalism second — pick any thread to explore.'
    }
  ],
  academic: [
    {
      id: 'persona_en_academic_1',
      title: 'What argument are we refining today?',
      subtitle:
        'From framing to evidence and limitations, let’s make every sentence earn its place.'
    },
    {
      id: 'persona_en_academic_2',
      title: 'A sharp question frames the work',
      subtitle: 'Bring your notes, tables, or manuscript section when you’re ready.'
    }
  ],
  playful: [
    {
      id: 'persona_en_playful_1',
      title: 'What are we cooking up today?',
      subtitle: 'Serious bugs, wild prototypes, or half-baked hunches — toss one in.'
    },
    {
      id: 'persona_en_playful_2',
      title: 'Ready when you are',
      subtitle: 'Hand me the messy parts and keep the fun decisions.'
    }
  ],
  custom: [
    {
      id: 'persona_en_custom_1',
      title: 'Tuned to your wavelength',
      subtitle: 'Ready in your custom style — tell me where you’d like to begin.'
    }
  ]
}

const ZH_RETURN_BY_PERSONA: Partial<Record<HomePersonaArchetype, GreetingTemplateFn>> = {
  concise: (focus) => ({
    id: 'behavior_zh_return_concise',
    title: '接上刚才的节奏',
    subtitle: `${focus}可一键继续，或直接发一个新任务。`
  }),
  reviewer: (focus) => ({
    id: 'behavior_zh_return_reviewer',
    title: '回到现场，继续推敲细节',
    subtitle: `${focus}的上下文仍在，随时可以复核或开启新议题。`
  }),
  mentor: (focus, cue) => ({
    id: 'behavior_zh_return_mentor',
    title: '欢迎回来，接着往前走一步',
    subtitle: `${cue}${focus}随时可续上，有新想法也随时聊。`
  }),
  academic: (focus) => ({
    id: 'behavior_zh_return_academic',
    title: '文脉未断，继续打磨',
    subtitle: `${focus}随时可接续，或开启新的研究与写作主题。`
  }),
  playful: (focus) => ({
    id: 'behavior_zh_return_playful',
    title: '回来啦，接着刚才的好戏',
    subtitle: `${focus}给你留着位子呢，或者今天换个新花样？`
  })
}

const EN_RETURN_BY_PERSONA: Partial<Record<HomePersonaArchetype, GreetingTemplateFn>> = {
  concise: (focus) => ({
    id: 'behavior_en_return_concise',
    title: 'Pick up the momentum',
    subtitle: `Resume ${focus} below, or drop in the next task.`
  }),
  reviewer: (focus) => ({
    id: 'behavior_en_return_reviewer',
    title: 'Back to the evidence',
    subtitle: `${focus} is ready for another pass — or open a fresh question.`
  }),
  mentor: (focus, cue) => ({
    id: 'behavior_en_return_mentor',
    title: 'Welcome back — ready for the next step?',
    subtitle: `${cue}${focus} is waiting whenever you’d like to continue.`
  }),
  academic: (focus) => ({
    id: 'behavior_en_return_academic',
    title: 'Right back into the argument',
    subtitle: `Continue ${focus} below, or frame a new line of inquiry.`
  }),
  playful: (focus) => ({
    id: 'behavior_en_return_playful',
    title: 'Back in action — where were we?',
    subtitle: `Saved your seat on ${focus}, or we can chase a brand-new idea.`
  })
}

export function detectPersonaArchetype(personaMarkdown?: string | null): HomePersonaArchetype {
  const normalized = (personaMarkdown ?? '').trim()
  if (!normalized) return 'none'
  for (const rule of PERSONA_RULES) {
    if (rule.pattern.test(normalized)) return rule.archetype
  }
  return 'custom'
}

function isAttentionStatus(status?: string, unreadKind?: string | null): boolean {
  return (
    status === 'needs_approval' ||
    status === 'needs_input' ||
    status === 'failed' ||
    unreadKind === 'attention'
  )
}

function isRunningStatus(status?: string, backgroundRunning?: boolean): boolean {
  return status === 'running' || status === 'queued' || Boolean(backgroundRunning)
}

function focusLabelForItem(item: HomeRecentWorkItem): string | null {
  const raw = item.project?.name || item.session.name || item.session.firstMessage || ''
  const trimmed = raw.trim()
  if (!trimmed) return null
  return trimmed.length > 26 ? `${trimmed.slice(0, 25)}…` : trimmed
}

export function detectUserBehaviorSignal(
  recentWork: readonly HomeRecentWorkItem[] | undefined,
  celestial: Pick<HomeCelestialState, 'skyPhase'>
): { signal: HomeBehaviorSignal; focusLabel: string | null } {
  if (!recentWork || recentWork.length === 0) {
    return { signal: 'none', focusLabel: null }
  }
  let runningItem: HomeRecentWorkItem | null = null
  for (let i = 0; i < recentWork.length; i += 1) {
    const item = recentWork[i]
    if (isAttentionStatus(item.session.status, item.session.unreadKind)) {
      return { signal: 'needs_attention', focusLabel: focusLabelForItem(item) }
    }
    if (!runningItem && isRunningStatus(item.session.status, item.session.backgroundRunning)) {
      runningItem = item
    }
  }
  if (runningItem) {
    return { signal: 'active_work', focusLabel: focusLabelForItem(runningItem) }
  }
  return {
    signal: celestial.skyPhase === 'night' ? 'deep_night_builder' : 'returning_builder',
    focusLabel: focusLabelForItem(recentWork[0])
  }
}

function pickBySeed<T>(items: readonly T[], seed: number): T {
  const idx = ((Math.floor(seed) % items.length) + items.length) % items.length
  return items[idx]
}

function weatherCue(language: UiLanguage, condition?: HomeWeatherCondition): string {
  const isRain = condition === 'rain' || condition === 'drizzle' || condition === 'thunderstorm'
  if (language === 'zh-CN') {
    if (isRain) return '窗外有雨，'
    return condition === 'snow' ? '窗外落雪，' : ''
  }
  if (isRain) return 'Rain outside — '
  return condition === 'snow' ? 'Snow outside — ' : ''
}

function resolveBehaviorGreetingZh(
  signal: Exclude<HomeBehaviorSignal, 'none'>,
  persona: HomePersonaArchetype,
  focus: string,
  cue: string
): GreetingCandidate {
  if (signal === 'needs_attention') {
    if (persona === 'concise') {
      return {
        id: 'behavior_zh_attention_concise',
        title: '有待确认项等你拍板',
        subtitle: `${focus}正等待你的决策，处理完即可继续推进。`
      }
    }
    if (persona === 'mentor') {
      return {
        id: 'behavior_zh_attention_mentor',
        title: '手头有一步正等你点亮',
        subtitle: `${focus}停在关键节点，先看看细节再一起往下走。`
      }
    }
    return {
      id: 'behavior_zh_attention_default',
      title: '有对话正等你确认',
      subtitle: `${focus}有待处理项，点击下方胶囊即可直接接续。`
    }
  }
  if (signal === 'active_work') {
    return persona === 'reviewer'
      ? {
          id: 'behavior_zh_active_reviewer',
          title: '任务仍在推演，正好复盘假设',
          subtitle: `${focus}正在运行，你也可以同时开启新的验证思路。`
        }
      : {
          id: 'behavior_zh_active_default',
          title: '后台正在运转，灵感不必等待',
          subtitle: `${focus}仍在推进中，随时可以并行发起下一件事。`
        }
  }
  if (signal === 'deep_night_builder') {
    if (persona === 'concise') {
      return {
        id: 'behavior_zh_night_concise',
        title: '夜深安静，收完这一步',
        subtitle: `${focus}随时可接续，或直接开启新任务。`
      }
    }
    if (persona === 'mentor') {
      return {
        id: 'behavior_zh_night_mentor',
        title: '夜色已深，依然在打磨好想法',
        subtitle: `${cue}不急，把${focus}最关键的一步先落稳。`
      }
    }
    return {
      id: 'behavior_zh_night_default',
      title: '夜深人静，正宜专注思考',
      subtitle: `${cue}${focus}还在手边，随时接着往下推。`
    }
  }
  const byPersona = ZH_RETURN_BY_PERSONA[persona]
  return byPersona
    ? byPersona(focus, cue)
    : {
        id: 'behavior_zh_return_default',
        title: '顺着刚才的思路，继续推进',
        subtitle: `${cue}${focus}已准备好，也可以直接开启一段新对话。`
      }
}

function resolveBehaviorGreetingEn(
  signal: Exclude<HomeBehaviorSignal, 'none'>,
  persona: HomePersonaArchetype,
  focus: string,
  cue: string
): GreetingCandidate {
  if (signal === 'needs_attention') {
    return persona === 'concise'
      ? {
          id: 'behavior_en_attention_concise',
          title: 'A decision is waiting on you',
          subtitle: `${focus} needs your input before moving forward.`
        }
      : {
          id: 'behavior_en_attention_default',
          title: 'One thread needs your eyes',
          subtitle: `${focus} is paused for your review — jump back in below.`
        }
  }
  if (signal === 'active_work') {
    return {
      id: 'behavior_en_active_default',
      title: 'Work is moving in the background',
      subtitle: `${focus} is still running — feel free to start another thread here.`
    }
  }
  if (signal === 'deep_night_builder') {
    return persona === 'concise'
      ? {
          id: 'behavior_en_night_concise',
          title: 'Quiet hours — close out the loop',
          subtitle: `Pick up ${focus} below or kick off something new.`
        }
      : {
          id: 'behavior_en_night_default',
          title: 'Late-night focus, zero noise',
          subtitle: `${cue}${focus} is right where you left it.`
        }
  }
  const byPersona = EN_RETURN_BY_PERSONA[persona]
  return byPersona
    ? byPersona(focus, cue)
    : {
        id: 'behavior_en_return_default',
        title: 'Pick up right where you left off',
        subtitle: `${cue}${focus} is ready below, or start something fresh.`
      }
}

export function getPhilosophicalPoetryPool(language: UiLanguage): readonly GreetingCandidate[] {
  return language === 'zh-CN' ? ZH_PHILOSOPHICAL_POETRY : EN_PHILOSOPHICAL_POETRY
}

/**
 * Resolves the home screen greeting from:
 * 1. Active user behavior (recent sessions/attention/running/late-night) shaped by assistant persona,
 * 2. Assistant persona style when no recent behavior exists,
 * 3. Language-native philosophical poetry rotation when neither is configured.
 */
export function resolveHomeGreeting(
  celestial: Pick<HomeCelestialState, 'skyPhase'>,
  condition?: HomeWeatherCondition,
  context: HomeGreetingContext = {}
): HomeGreeting {
  const language = context.language ?? getUiLanguage()
  const persona = detectPersonaArchetype(context.personaMarkdown)
  const { signal: behavior, focusLabel } = detectUserBehaviorSignal(context.recentWork, celestial)
  const seed = context.rotationSeed ?? 0

  if (behavior !== 'none') {
    const focus =
      language === 'zh-CN'
        ? focusLabel
          ? `「${focusLabel}」`
          : '最近的任务'
        : focusLabel
          ? `“${focusLabel}”`
          : 'your recent thread'
    const cue = weatherCue(language, condition)
    const picked =
      language === 'zh-CN'
        ? resolveBehaviorGreetingZh(behavior, persona, focus, cue)
        : resolveBehaviorGreetingEn(behavior, persona, focus, cue)
    return { key: picked.id, source: 'behavior', persona, behavior, ...picked }
  }

  if (persona !== 'none') {
    const pool =
      language === 'zh-CN' ? ZH_PERSONA_GREETINGS[persona] : EN_PERSONA_GREETINGS[persona]
    const picked = pickBySeed(pool, seed)
    return { key: picked.id, source: 'persona', persona, behavior, ...picked }
  }

  const verse = pickBySeed(getPhilosophicalPoetryPool(language), seed)
  return { key: verse.id, source: 'poetry', persona, behavior, ...verse }
}
