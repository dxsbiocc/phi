/**
 * Shell commands must never change the user's shell profiles, credentials or
 * tool configuration in their home directory. Other writes outside the project
 * still go through the approval prompt; these cannot be approved.
 */

const PROTECTED_HOME_ENTRIES = [
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.bash_logout',
  '.profile',
  '.zshrc',
  '.zprofile',
  '.zshenv',
  '.zlogin',
  '.cshrc',
  '.tcshrc',
  '.kshrc',
  '.condarc',
  '.mambarc',
  '.netrc',
  '.gitconfig',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  '.Rprofile',
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.config',
  '.phi'
]

// `~/x`, `$HOME/x`, `${HOME}/x`, `/home/<user>/x`, `/Users/<user>/x`, `/root/x`.
const HOME_PREFIX = String.raw`(?:~|\$HOME|\$\{HOME\}|/home/[^/\s'"]+|/Users/[^/\s'"]+|/root)`
const ENTRY = PROTECTED_HOME_ENTRIES.map((entry) => entry.replace('.', '\\.')).join('|')
const PROTECTED_PATH = new RegExp(String.raw`^['"]?${HOME_PREFIX}/(?:${ENTRY})(?:/|['"]?$)`)

import {
  evalCommandArgs,
  parseSimpleCommand,
  splitShellPipelines,
  unwrapCommandPrefix
} from './shell-command-parse'
import {
  shellCommandChangesDirToMatchingPath,
  shellCommandWritesMatchingPath
} from './shell-command-scan'

// Installers that edit shell profiles themselves.
const PROFILE_EDITORS = [
  /^(?:conda|mamba)\s+init\b/,
  /^micromamba\s+shell\s+init\b/,
  /^(?:conda|mamba|micromamba)\s+config\b.*--(?:set|add|append|prepend|remove)\b/
]

function isProtected(word: string): boolean {
  return PROTECTED_PATH.test(word.replace(/^(?:of|--?[\w-]+)=/, ''))
}

function stageProfileEditor(stage: string, depth: number): string | undefined {
  const { words } = parseSimpleCommand(stage)
  const unwrapped = unwrapCommandPrefix(words)
  if (unwrapped.length === 0) return undefined
  const unwrappedText = unwrapped.join(' ')
  if (PROFILE_EDITORS.some((pattern) => pattern.test(unwrappedText))) return unwrapped[0]
  if (unwrapped[0] !== 'eval') return undefined
  const evalArgs = evalCommandArgs(unwrapped.slice(1))
  return evalArgs.length > 0 ? profileEditorCommand(evalArgs.join(' '), depth + 1) : undefined
}

function profileEditorCommand(command: string, depth = 0): string | undefined {
  if (depth > 4) return undefined
  for (const pipeline of splitShellPipelines(command)) {
    for (const stage of pipeline) {
      const matched = stageProfileEditor(stage, depth)
      if (matched) return matched
    }
  }
  return undefined
}

/** The protected home file a shell command would write, if any. */
export function protectedShellWrite(command: string): string | undefined {
  if (!command.trim()) return undefined
  return shellCommandWritesMatchingPath(command, isProtected) ?? profileEditorCommand(command)
}

export { shellCommandChangesDirToMatchingPath, shellCommandWritesMatchingPath }
