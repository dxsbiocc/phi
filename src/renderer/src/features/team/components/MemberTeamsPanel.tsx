import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { Button, Paper, Stack, Typography } from '@mui/material'
import { useAppSnackbarMessage } from '../../../lib/appSnackbar'
import type {
  TeamSourceInput,
  TeamSourcePreview,
  TeamSubmissionCandidate,
  TeamSubmissionDeliveryResult
} from '../../../../../shared/teamPackTypes'

import { useUiLanguage } from '../../../lib/i18n'
import type { TeamPackMemberController } from '../hooks/useTeamPackMember'
import { teamCopy } from '../lib/teamCopy'
import { teamErrorText } from '../lib/teamErrors'
import { packageSelectionKey } from '../lib/teamPackages'
import type { TeamSourceView } from '../lib/teamTypes'
import { AddTeamSourceDialogView, type SourceLocationKind } from './AddTeamSourceDialog'
import { MemberIdentityCard } from './MemberIdentityCard'
import { MemberSubmissionDialog } from './MemberSubmissionDialog'
import { PassphraseDialog, type PassphraseDialogKind } from './PassphraseDialog'
import { RemoveTeamSourceDialog } from './RemoveTeamSourceDialog'
import { TeamSourceList } from './TeamSourceList'

type MemberNotice =
  'sourceAdded' | 'sourceRemoved' | 'memberBackupImported' | 'memberBackupExported'

const HEADER_ROW_SX = { justifyContent: 'space-between', alignItems: { sm: 'center' } } as const
const PAPER_SX = { p: 2, borderRadius: 1 } as const

// eslint-disable-next-line max-lines-per-function, complexity -- one coordinator preserves dialog drafts across live language changes
export const MemberTeamsPanel = memo(function MemberTeamsPanel({
  controller
}: {
  controller: TeamPackMemberController
}): React.JSX.Element {
  useUiLanguage()
  const [addOpen, setAddOpen] = useState(false)
  const [locationKind, setLocationKind] = useState<SourceLocationKind>('directory')
  const [locationValue, setLocationValue] = useState('')
  const [fingerprint, setFingerprint] = useState('')
  const [preview, setPreview] = useState<TeamSourcePreview | null>(null)
  const [removeTarget, setRemoveTarget] = useState<TeamSourceView | null>(null)
  const [backupKind, setBackupKind] = useState<PassphraseDialogKind | null>(null)
  const [notice, setNotice] = useState<MemberNotice | null>(null)
  const [submissionTarget, setSubmissionTarget] = useState<TeamSourceView | null>(null)
  const [submissionCandidates, setSubmissionCandidates] = useState<TeamSubmissionCandidate[]>([])
  const [submissionSelected, setSubmissionSelected] = useState<string[]>([])
  const [submissionNote, setSubmissionNote] = useState('')
  const [submissionResult, setSubmissionResult] = useState<TeamSubmissionDeliveryResult | null>(
    null
  )
  const previewRequest = useRef(0)
  const controllerRef = useRef(controller)
  useEffect(() => {
    controllerRef.current = controller
  }, [controller])

  function sourceInput(): TeamSourceInput {
    return {
      fingerprint: fingerprint.trim(),
      location:
        locationKind === 'directory'
          ? { kind: 'directory', path: locationValue.trim() }
          : { kind: 'https', url: locationValue.trim() }
    }
  }

  const closeAdd = useCallback((): void => {
    previewRequest.current += 1
    setAddOpen(false)
    setPreview(null)
    controllerRef.current.clearError()
  }, [])

  const invalidatePreview = useCallback((): void => {
    previewRequest.current += 1
    setPreview(null)
  }, [])

  const closeSubmission = useCallback((): void => {
    setSubmissionTarget(null)
    setSubmissionCandidates([])
    setSubmissionSelected([])
    setSubmissionNote('')
    setSubmissionResult(null)
    controllerRef.current.clearError()
  }, [])

  const handleCheckSource = useCallback((source: TeamSourceView): void => {
    void controllerRef.current.checkSource(source.id)
  }, [])

  const handleOpenSubmission = useCallback((source: TeamSourceView): void => {
    setSubmissionTarget(source)
    setSubmissionCandidates([])
    setSubmissionSelected([])
    setSubmissionNote('')
    setSubmissionResult(null)
    void controllerRef.current.listSubmissionCandidates(source.id).then((candidates) => {
      if (candidates) setSubmissionCandidates(candidates)
    })
  }, [])

  const handleToggleCandidate = useCallback((candidate: TeamSubmissionCandidate): void => {
    if (!candidate.canSubmit) return
    const key = packageSelectionKey(candidate)
    setSubmissionSelected((current) =>
      current.includes(key) ? current.filter((entry) => entry !== key) : [...current, key]
    )
  }, [])

  const clearNotice = useCallback((): void => setNotice(null), [])

  const error = teamErrorText(controller.errorCode)
  useAppSnackbarMessage(
    error && !addOpen && !backupKind ? error : null,
    'error',
    controller.clearError
  )
  useAppSnackbarMessage(notice ? teamCopy[notice] : null, 'success', clearNotice)

  return (
    <Stack spacing={2}>
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={HEADER_ROW_SX}>
        <div>
          <Typography variant="h5">{teamCopy.joinedTeams}</Typography>
          <Typography variant="body2" color="text.secondary">
            {teamCopy.joinedTeamsHint}
          </Typography>
        </div>
        <Button variant="contained" onClick={() => setAddOpen(true)}>
          {teamCopy.addTeam}
        </Button>
      </Stack>
      <MemberIdentityCard
        recipient={controller.publicKey}
        errorCode={!controller.publicKey ? controller.errorCode : null}
        onCopy={() => {
          if (controller.publicKey) void navigator.clipboard.writeText(controller.publicKey)
        }}
        onExport={() => setBackupKind('member-export')}
        onImport={() => setBackupKind('member-import')}
      />
      <Paper variant="outlined" sx={PAPER_SX}>
        {controller.sources.length === 0 ? (
          <Typography variant="body2" color="text.secondary">
            {controller.busy === 'load-member' ? teamCopy.loading : teamCopy.noTeamSources}
          </Typography>
        ) : (
          <TeamSourceList
            sources={controller.sources}
            busySourceId={controller.busy}
            onCheck={handleCheckSource}
            onRemove={setRemoveTarget}
            onSubmit={handleOpenSubmission}
          />
        )}
      </Paper>
      <AddTeamSourceDialogView
        open={addOpen}
        locationKind={locationKind}
        locationValue={locationValue}
        fingerprint={fingerprint}
        preview={preview}
        busy={
          controller.busy === 'pick-source'
            ? 'pick'
            : controller.busy === 'preview-source'
              ? 'preview'
              : controller.busy === 'add-source'
                ? 'save'
                : null
        }
        errorCode={controller.errorCode}
        onLocationKindChange={(kind) => {
          invalidatePreview()
          setLocationKind(kind)
          setLocationValue('')
        }}
        onLocationValueChange={(value) => {
          invalidatePreview()
          setLocationValue(value)
        }}
        onFingerprintChange={(value) => {
          invalidatePreview()
          setFingerprint(value)
        }}
        onPickDirectory={() => {
          void controller.pickDirectory().then((path) => {
            if (path) {
              invalidatePreview()
              setLocationValue(path)
            }
          })
        }}
        onPreview={() => {
          const request = ++previewRequest.current
          const input = sourceInput()
          void controller.previewSource(input).then((result) => {
            if (previewRequest.current === request) setPreview(result)
          })
        }}
        onSave={() => {
          if (!preview) return
          const confirmedInput: TeamSourceInput = {
            location: preview.location,
            fingerprint: preview.publicKeyFingerprint
          }
          void controller.addSource(confirmedInput).then((saved) => {
            if (saved) {
              setNotice('sourceAdded')
              closeAdd()
            }
          })
        }}
        onClose={closeAdd}
      />
      <RemoveTeamSourceDialog
        source={removeTarget}
        busy={Boolean(removeTarget && controller.busy === `remove:${removeTarget.id}`)}
        onClose={() => setRemoveTarget(null)}
        onConfirm={() => {
          if (!removeTarget) return
          void controller.removeSource(removeTarget.id).then((removed) => {
            if (removed) {
              setRemoveTarget(null)
              setNotice('sourceRemoved')
            }
          })
        }}
      />
      <MemberSubmissionDialog
        open={submissionTarget !== null}
        teamName={submissionTarget?.teamName ?? ''}
        candidates={submissionCandidates}
        selected={submissionSelected}
        note={submissionNote}
        busy={Boolean(
          submissionTarget &&
          (controller.busy === `submission-candidates:${submissionTarget.id}` ||
            controller.busy === `submit:${submissionTarget.id}`)
        )}
        errorCode={submissionTarget ? controller.errorCode : null}
        result={submissionResult}
        onToggle={handleToggleCandidate}
        onNoteChange={setSubmissionNote}
        onClose={closeSubmission}
        onSubmit={() => {
          if (!submissionTarget) return
          const selected = new Set(submissionSelected)
          const packages = submissionCandidates
            .filter(
              (candidate) => candidate.canSubmit && selected.has(packageSelectionKey(candidate))
            )
            .map(({ type, id }) => ({ type, id }))
          const note = submissionNote.length > 0 ? submissionNote : undefined
          void controller
            .submitPackages(submissionTarget.id, packages, note)
            .then((result) => setSubmissionResult(result))
        }}
      />
      <PassphraseDialog
        open={backupKind !== null}
        kind={backupKind ?? 'member-export'}
        busy={controller.busy === backupKind}
        errorCode={controller.errorCode}
        onClose={() => setBackupKind(null)}
        onSubmit={(passphrase) => {
          const operation =
            backupKind === 'member-import' ? controller.importBackup : controller.exportBackup
          void operation(passphrase).then((completed) => {
            if (!completed) return
            setNotice(
              backupKind === 'member-import' ? 'memberBackupImported' : 'memberBackupExported'
            )
            setBackupKind(null)
          })
        }}
      />
    </Stack>
  )
})
