import { getUiLanguage, type UiLanguage } from '../../../lib/i18n'

export type HomePersonaArchetype =
  'concise' | 'reviewer' | 'mentor' | 'academic' | 'playful' | 'custom' | 'none'

export type HomeGreetingSource = 'persona' | 'poetry'

export interface HomeGreetingContext {
  language?: UiLanguage
  personaMarkdown?: string | null
  /** Deterministic index for rotating candidate greetings/poems (e.g., 2-hour slot). */
  rotationSeed?: number
}

export interface HomeGreeting {
  key: string
  source: HomeGreetingSource
  persona: HomePersonaArchetype
  title: string
  subtitle: string
}

interface GreetingCandidate {
  id: string
  title: string
  subtitle: string
}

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

export function detectPersonaArchetype(personaMarkdown?: string | null): HomePersonaArchetype {
  const normalized = (personaMarkdown ?? '').trim()
  if (!normalized) return 'none'
  for (const rule of PERSONA_RULES) {
    if (rule.pattern.test(normalized)) return rule.archetype
  }
  return 'custom'
}

function pickBySeed<T>(items: readonly T[], seed: number): T {
  const idx = ((Math.floor(seed) % items.length) + items.length) % items.length
  return items[idx]
}

export function getPhilosophicalPoetryPool(language: UiLanguage): readonly GreetingCandidate[] {
  return language === 'zh-CN' ? ZH_PHILOSOPHICAL_POETRY : EN_PHILOSOPHICAL_POETRY
}

/**
 * Resolves the home screen greeting strictly from:
 * 1. Assistant persona style when configured,
 * 2. Language-native philosophical poetry rotation when no persona is configured.
 * Active conversations never hijack the hero greeting.
 */
export function resolveHomeGreeting(context: HomeGreetingContext = {}): HomeGreeting {
  const language = context.language ?? getUiLanguage()
  const persona = detectPersonaArchetype(context.personaMarkdown)
  const seed = context.rotationSeed ?? 0

  if (persona !== 'none') {
    const pool =
      language === 'zh-CN' ? ZH_PERSONA_GREETINGS[persona] : EN_PERSONA_GREETINGS[persona]
    const picked = pickBySeed(pool, seed)
    return { key: picked.id, source: 'persona', persona, ...picked }
  }

  const verse = pickBySeed(getPhilosophicalPoetryPool(language), seed)
  return { key: verse.id, source: 'poetry', persona, ...verse }
}
