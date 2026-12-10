import { useCallback, useRef, useState } from 'react'
import { MAX_PROMPT_IMAGES, type PromptImageInput } from '../../../../../shared/promptImageTypes'
import type { SessionPermissionMode, WorkMode } from '../../../../../shared/sessionMode'
import type { Project } from '../../../types'

type HomePromptDraft = {
  text: string
  images: PromptImageInput[]
  projectId: string | null
  permissionMode: SessionPermissionMode
  workMode: WorkMode
}

export type HomeProjectSelection = {
  key: number
  projectId: string | null
}

export function applyHomeProjectSelection(
  state: { projectId: string | null; appliedKey: number | null },
  selection: HomeProjectSelection | null
): { projectId: string | null; appliedKey: number | null } {
  if (!selection || selection.key === state.appliedKey) return state
  return { projectId: selection.projectId, appliedKey: selection.key }
}

type HomePromptController = {
  draft: string
  setDraft: (value: string) => void
  images: PromptImageInput[]
  addImages: (images: PromptImageInput[]) => void
  removeImage: (index: number) => void
  projectId: string | null
  setProjectId: (projectId: string | null) => void
  selectedProject: Project | null
  permissionMode: SessionPermissionMode
  workMode: WorkMode
  disabled: boolean
  canSend: boolean
  selectPermissionMode: (mode: SessionPermissionMode) => void
  selectWorkMode: (mode: WorkMode) => void
  submit: () => void
}

type HomeSelectionState = Pick<HomePromptController, 'projectId' | 'setProjectId'>
type HomeModeState = Pick<
  HomePromptController,
  'permissionMode' | 'workMode' | 'selectPermissionMode' | 'selectWorkMode'
>
type HomeSubmissionState = Pick<
  HomePromptController,
  'draft' | 'setDraft' | 'images' | 'addImages' | 'removeImage' | 'disabled' | 'submit'
>

function useHomeProjectSelection(selection: HomeProjectSelection | null): HomeSelectionState {
  const [projectId, setProjectId] = useState<string | null>(null)
  const [appliedKey, setAppliedKey] = useState<number | null>(null)
  const next = applyHomeProjectSelection({ projectId, appliedKey }, selection)
  if (next.projectId !== projectId) setProjectId(next.projectId)
  if (next.appliedKey !== appliedKey) setAppliedKey(next.appliedKey)
  return { projectId, setProjectId }
}

function useHomeModes(selectedProject: Project | null): HomeModeState {
  const [permissionModes, setPermissionModes] = useState<Record<string, SessionPermissionMode>>({})
  const [workModes, setWorkModes] = useState<Record<string, WorkMode>>({})
  const key = selectedProject?.id ?? 'ordinary'
  const inheritedPermission: SessionPermissionMode = selectedProject?.permissionMode ?? 'auto'
  const permissionMode = permissionModes[key] ?? inheritedPermission
  const workMode = workModes[key] ?? 'auto'
  const selectPermissionMode = (nextMode: SessionPermissionMode): void => {
    setPermissionModes((current) =>
      current[key] === nextMode ? current : { ...current, [key]: nextMode }
    )
  }
  const selectWorkMode = (nextMode: WorkMode): void => {
    setWorkModes((current) =>
      current[key] === nextMode ? current : { ...current, [key]: nextMode }
    )
  }
  return { permissionMode, workMode, selectPermissionMode, selectWorkMode }
}

function useHomeSubmission(
  busy: boolean,
  selectedProject: Project | null,
  permissionMode: SessionPermissionMode,
  workMode: WorkMode,
  onStart: (request: HomePromptDraft) => Promise<void>
): HomeSubmissionState {
  const [draft, setDraft] = useState('')
  const [images, setImages] = useState<PromptImageInput[]>([])
  const [starting, setStarting] = useState(false)
  const startingRef = useRef(false)
  const disabled = busy || starting
  const addImages = useCallback((nextImages: PromptImageInput[]): void => {
    setImages((current) => [...current, ...nextImages].slice(0, MAX_PROMPT_IMAGES))
  }, [])
  const removeImage = useCallback((index: number): void => {
    setImages((current) => current.filter((_, imageIndex) => imageIndex !== index))
  }, [])
  const submit = (): void => {
    const text = draft.trim()
    if ((!text && images.length === 0) || disabled || startingRef.current) return
    startingRef.current = true
    setStarting(true)
    void onStart({
      text,
      images,
      projectId: selectedProject?.id ?? null,
      permissionMode,
      workMode
    })
      // A failed start keeps the text and images so the user can send again.
      .then(
        () => {
          setDraft('')
          setImages([])
        },
        () => undefined
      )
      .finally(() => {
        startingRef.current = false
        setStarting(false)
      })
  }
  return { draft, setDraft, images, addImages, removeImage, disabled, submit }
}

export function useHomePrompt(
  projects: Project[],
  busy: boolean,
  selection: HomeProjectSelection | null,
  onStart: (request: HomePromptDraft) => Promise<void>
): HomePromptController {
  const { projectId, setProjectId } = useHomeProjectSelection(selection)
  const selectedProject = projects.find((project) => project.id === projectId) ?? null
  const { permissionMode, workMode, selectPermissionMode, selectWorkMode } =
    useHomeModes(selectedProject)
  const prompt = useHomeSubmission(busy, selectedProject, permissionMode, workMode, onStart)
  return {
    draft: prompt.draft,
    setDraft: prompt.setDraft,
    images: prompt.images,
    addImages: prompt.addImages,
    removeImage: prompt.removeImage,
    projectId,
    setProjectId,
    selectedProject,
    permissionMode,
    workMode,
    disabled: prompt.disabled,
    canSend: (prompt.draft.trim().length > 0 || prompt.images.length > 0) && !prompt.disabled,
    selectPermissionMode,
    selectWorkMode,
    submit: prompt.submit
  }
}
