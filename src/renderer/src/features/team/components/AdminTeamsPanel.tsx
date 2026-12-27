import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Paper, Stack, Typography } from '@mui/material'
import { useAppSnackbarMessage } from '../../../lib/appSnackbar'
import type { InstalledPackageView } from '../../../../../shared/packageManagerTypes'
import type {
  TeamAdminMember,
  TeamAdminModelInput,
  TeamAdminRelease,
  TeamPackageSelection,
  TeamPendingSubmissionPackageView,
  TeamResourceSharing
} from '../../../../../shared/teamPackTypes'

import { useUiLanguage } from '../../../lib/i18n'
import { useTeamPackAdmin } from '../hooks/useTeamPackAdmin'
import { teamCopy } from '../lib/teamCopy'
import { teamErrorText } from '../lib/teamErrors'
import { packageSelectionKey } from '../lib/teamPackages'
import { AddAdminMemberDialogView, RemoveAdminMemberDialog } from './AdminMemberDialogs'
import { AdminMembersSection } from './AdminMembersSection'
import { AdminSubmissionsSection } from './AdminSubmissionsSection'
import { AdminTeamList, CreatedTeamBackupDialog } from './AdminTeamList'
import { CreateTeamDialog } from './CreateTeamDialog'
import { MemberModelsDialogView } from './MemberModelsDialog'
import { PassphraseDialog, type PassphraseDialogKind } from './PassphraseDialog'
import { ReleaseHistorySection, WithdrawReleaseDialog } from './ReleaseHistorySection'
import { TeamPublishSection } from './TeamPublishSection'

const emptyModel = (): TeamAdminModelInput => ({ providerId: '', label: '', apiKey: '' })
const DETAIL_CARD_SX = { p: 2, borderRadius: 1 } as const
const FINGERPRINT_SX = { overflowWrap: 'anywhere' } as const

type PublishablePackage = InstalledPackageView | TeamPendingSubmissionPackageView

type AdminNotice =
  | 'memberAdded'
  | 'memberRemoved'
  | 'modelsSaved'
  | 'adminBackupImported'
  | 'adminBackupExported'
  | 'submissionAccepted'
  | 'submissionImported'
  | 'submissionDeleted'

// eslint-disable-next-line max-lines-per-function -- one coordinator preserves dialog drafts across live language changes
export const AdminTeamsPanel = memo(function AdminTeamsPanel(): React.JSX.Element {
  useUiLanguage()
  const controller = useTeamPackAdmin()
  const [createOpen, setCreateOpen] = useState(false)
  const [teamName, setTeamName] = useState('')
  const [backupKind, setBackupKind] = useState<PassphraseDialogKind | null>(null)
  const [backupTeamId, setBackupTeamId] = useState<string | null>(null)
  const [addMemberOpen, setAddMemberOpen] = useState(false)
  const [memberName, setMemberName] = useState('')
  const [memberRecipient, setMemberRecipient] = useState('')
  const [removeMember, setRemoveMember] = useState<TeamAdminMember | null>(null)
  const [modelsMember, setModelsMember] = useState<TeamAdminMember | null>(null)
  const [models, setModels] = useState<TeamAdminModelInput[]>([])
  const [selectedPackages, setSelectedPackages] = useState<string[]>([])
  const [deselectedPendingPackages, setDeselectedPendingPackages] = useState<string[]>([])
  const [sharingByPackage, setSharingByPackage] = useState<Record<string, TeamResourceSharing>>({})
  const [announcement, setAnnouncement] = useState('')
  const [withdrawRelease, setWithdrawRelease] = useState<TeamAdminRelease | null>(null)
  const [notice, setNotice] = useState<AdminNotice | null>(null)

  const pendingSubmissionPackages = controller.detail?.pendingSubmissionPackages
  const publishPackages = useMemo<PublishablePackage[]>(
    () => [...controller.packages, ...(pendingSubmissionPackages ?? [])],
    [controller.packages, pendingSubmissionPackages]
  )

  const effectiveSelectedPackages = useMemo(() => {
    const availablePackageKeys = new Set(publishPackages.map(packageSelectionKey))
    const deselectedSet = new Set(deselectedPendingPackages)
    const merged = new Set<string>()
    for (const key of selectedPackages) {
      if (availablePackageKeys.has(key)) merged.add(key)
    }
    if (pendingSubmissionPackages) {
      for (const pkg of pendingSubmissionPackages) {
        const key = packageSelectionKey(pkg)
        if (!deselectedSet.has(key)) merged.add(key)
      }
    }
    return [...merged]
  }, [deselectedPendingPackages, pendingSubmissionPackages, publishPackages, selectedPackages])

  const effectiveSelectedSet = useMemo(
    () => new Set(effectiveSelectedPackages),
    [effectiveSelectedPackages]
  )

  const modelGrantsByMemberId = useMemo(() => {
    const grants = controller.detail?.modelGrants ?? []
    const map = new Map<string, (typeof grants)[number]['models']>()
    for (const grant of grants) {
      map.set(grant.memberId, grant.models)
    }
    return map
  }, [controller.detail?.modelGrants])

  const publishStateRef = useRef({
    controller,
    publishPackages,
    effectiveSelectedSet,
    selectedPackages,
    sharingByPackage,
    announcement
  })
  useEffect(() => {
    publishStateRef.current = {
      controller,
      publishPackages,
      effectiveSelectedSet,
      selectedPackages,
      sharingByPackage,
      announcement
    }
  }, [
    announcement,
    controller,
    effectiveSelectedSet,
    publishPackages,
    selectedPackages,
    sharingByPackage
  ])

  const openModels = useCallback(
    (member: TeamAdminMember): void => {
      const existing = modelGrantsByMemberId.get(member.memberId) ?? []
      setModelsMember(member)
      setModels(
        existing.length ? existing.map((model) => ({ ...model, apiKey: '' })) : [emptyModel()]
      )
    },
    [modelGrantsByMemberId]
  )

  const handleTogglePackage = useCallback((entry: PublishablePackage): void => {
    const key = packageSelectionKey(entry)
    const { effectiveSelectedSet: activeSet, selectedPackages: currentSelected } =
      publishStateRef.current
    if ('submissionId' in entry) {
      const currentlySelected = activeSet.has(key)
      setDeselectedPendingPackages((current) =>
        currentlySelected
          ? [...current.filter((value) => value !== key), key]
          : current.filter((value) => value !== key)
      )
    } else if (currentSelected.includes(key)) {
      setSelectedPackages((current) => current.filter((value) => value !== key))
      setSharingByPackage((sharing) => {
        const next = { ...sharing }
        delete next[key]
        return next
      })
    } else {
      setSelectedPackages((current) => [...current, key])
      setSharingByPackage((sharing) => ({ ...sharing, [key]: 'team-only' }))
    }
  }, [])

  const handleSharingChange = useCallback(
    (entry: PublishablePackage, sharing: TeamResourceSharing): void => {
      setSharingByPackage((current) => ({
        ...current,
        [packageSelectionKey(entry)]: sharing
      }))
    },
    []
  )

  const handlePublish = useCallback((): void => {
    const {
      controller: ctrl,
      publishPackages: pkgs,
      effectiveSelectedSet: selected,
      sharingByPackage: sharingMap,
      announcement: rawAnnouncement
    } = publishStateRef.current
    const currentTeamId = ctrl.detail?.teamId
    const selections: TeamPackageSelection[] = []
    for (const entry of pkgs) {
      const key = packageSelectionKey(entry)
      if (!selected.has(key)) continue
      const source = 'teamSource' in entry ? entry.teamSource : undefined
      if (
        source !== undefined &&
        source.teamId !== currentTeamId &&
        source.sharing !== 'forwardable'
      ) {
        continue
      }
      const pendingSubmissionId = 'submissionId' in entry ? entry.submissionId : undefined
      selections.push({
        type: entry.type,
        id: entry.id,
        sharing: sharingMap[key] ?? 'team-only',
        ...(pendingSubmissionId ? { pendingSubmissionId } : {})
      })
    }
    const text = rawAnnouncement.trim().length > 0 ? rawAnnouncement : undefined
    void ctrl.publish(selections, text).then((published) => {
      if (published) setAnnouncement('')
    })
  }, [])

  const handleAnnounceOnly = useCallback((): void => {
    const { controller: ctrl, announcement: rawAnnouncement } = publishStateRef.current
    void ctrl.announceOnly(rawAnnouncement).then((published) => {
      if (published) setAnnouncement('')
    })
  }, [])

  const resetTeamScopedState = useCallback((): void => {
    setAddMemberOpen(false)
    setMemberName('')
    setMemberRecipient('')
    setRemoveMember(null)
    setModelsMember(null)
    setModels([])
    setSelectedPackages([])
    setDeselectedPendingPackages([])
    setSharingByPackage({})
    setAnnouncement('')
    setWithdrawRelease(null)
    setNotice(null)
  }, [])

  const clearNotice = useCallback((): void => setNotice(null), [])

  const error = teamErrorText(controller.errorCode)
  useAppSnackbarMessage(error && !backupKind ? error : null, 'error', controller.clearError)
  useAppSnackbarMessage(notice ? teamCopy[notice] : null, 'success', clearNotice)

  return (
    <Stack spacing={2}>
      <AdminTeamList
        teams={controller.teams}
        selectedTeamId={controller.detail?.teamId ?? null}
        onSelect={(team) => {
          resetTeamScopedState()
          void controller.selectTeam(team.teamId)
        }}
        onCreate={() => setCreateOpen(true)}
        onRestore={() => setBackupKind('admin-import')}
        onCopyFingerprint={(fingerprint) => void navigator.clipboard.writeText(fingerprint)}
      />
      {controller.detail ? (
        <>
          <Paper variant="outlined" sx={DETAIL_CARD_SX}>
            <Stack spacing={1}>
              <Typography variant="h5">{controller.detail.name}</Typography>
              <Typography component="code" variant="body2" sx={FINGERPRINT_SX}>
                {controller.detail.publicKeyFingerprint}
              </Typography>
              <Button
                variant="outlined"
                onClick={() => {
                  setBackupTeamId(controller.detail!.teamId)
                  setBackupKind('admin-export')
                }}
              >
                {teamCopy.backupSigningKeyNow}
              </Button>
            </Stack>
          </Paper>
          <AdminMembersSection
            members={controller.detail.members}
            modelGrants={controller.detail.modelGrants}
            onAdd={() => setAddMemberOpen(true)}
            onEditModels={openModels}
            onRemove={setRemoveMember}
          />
          <AdminSubmissionsSection
            submissions={controller.submissions}
            busy={controller.busy !== null}
            onRefresh={() => void controller.refreshSubmissions()}
            onImport={() => {
              void controller.importSubmission().then((imported) => {
                if (imported) setNotice('submissionImported')
              })
            }}
            onAccept={(submission) => {
              void controller.acceptSubmission(submission.entryId).then((accepted) => {
                if (accepted) setNotice('submissionAccepted')
              })
            }}
            onDelete={(submission) => {
              void controller.deleteSubmission(submission.entryId).then((deleted) => {
                if (deleted) setNotice('submissionDeleted')
              })
            }}
          />
          <TeamPublishSection
            storeDir={controller.detail.storeDir}
            teamId={controller.detail.teamId}
            latestRelease={controller.detail.latestRelease}
            packages={publishPackages}
            selected={effectiveSelectedPackages}
            sharingByKey={sharingByPackage}
            announcement={announcement}
            busy={controller.busy === 'publish'}
            published={controller.published}
            onToggle={handleTogglePackage}
            onSharingChange={handleSharingChange}
            onAnnouncementChange={setAnnouncement}
            onPublish={handlePublish}
            onAnnounceOnly={handleAnnounceOnly}
          />
          <ReleaseHistorySection
            releases={controller.detail.releases}
            onWithdraw={setWithdrawRelease}
          />
        </>
      ) : null}
      <CreateTeamDialog
        open={createOpen}
        name={teamName}
        busy={controller.busy === 'create-team'}
        onNameChange={setTeamName}
        onClose={() => setCreateOpen(false)}
        onSubmit={() => {
          void controller.createTeam(teamName.trim()).then((created) => {
            if (created) {
              resetTeamScopedState()
              setCreateOpen(false)
              setTeamName('')
            }
          })
        }}
      />
      <CreatedTeamBackupDialog
        team={controller.createdTeam}
        onCopy={() => {
          if (controller.createdTeam) {
            void navigator.clipboard.writeText(controller.createdTeam.publicKeyFingerprint)
          }
        }}
        onExport={() => {
          setBackupTeamId(controller.createdTeam?.teamId ?? null)
          controller.setCreatedTeam(null)
          setBackupKind('admin-export')
        }}
        onClose={() => controller.setCreatedTeam(null)}
      />
      <AddAdminMemberDialogView
        open={addMemberOpen}
        displayName={memberName}
        recipient={memberRecipient}
        busy={controller.busy === 'add-member'}
        errorCode={controller.errorCode}
        onDisplayNameChange={setMemberName}
        onRecipientChange={setMemberRecipient}
        onClose={() => setAddMemberOpen(false)}
        onSubmit={() => {
          void controller.addMember(memberName.trim(), memberRecipient.trim()).then((added) => {
            if (!added) return
            setAddMemberOpen(false)
            setMemberName('')
            setMemberRecipient('')
            setNotice('memberAdded')
          })
        }}
      />
      <RemoveAdminMemberDialog
        member={removeMember}
        busy={controller.busy === 'remove-member'}
        onClose={() => setRemoveMember(null)}
        onConfirm={() => {
          if (!removeMember) return
          void controller.removeMember(removeMember.memberId).then((removed) => {
            if (!removed) return
            setRemoveMember(null)
            setNotice('memberRemoved')
          })
        }}
      />
      <MemberModelsDialogView
        open={modelsMember !== null}
        memberName={modelsMember?.displayName ?? ''}
        models={models}
        busy={controller.busy === 'save-models'}
        errorCode={controller.errorCode}
        onAdd={() => setModels((current) => [...current, emptyModel()])}
        onRemove={(index) => setModels((current) => current.filter((_, row) => row !== index))}
        onChange={(index, model) =>
          setModels((current) => current.map((entry, row) => (row === index ? model : entry)))
        }
        onClose={() => {
          setModels([])
          setModelsMember(null)
        }}
        onSubmit={() => {
          if (!modelsMember) return
          void controller.setMemberModels(modelsMember.memberId, models).then((saved) => {
            if (!saved) return
            setModels([])
            setModelsMember(null)
            setNotice('modelsSaved')
          })
        }}
      />
      <WithdrawReleaseDialog
        release={withdrawRelease}
        busy={controller.busy === 'withdraw'}
        onClose={() => setWithdrawRelease(null)}
        onConfirm={() => {
          if (!withdrawRelease) return
          void controller.withdraw(withdrawRelease.release).then((withdrawn) => {
            if (withdrawn) setWithdrawRelease(null)
          })
        }}
      />
      <PassphraseDialog
        open={backupKind !== null}
        kind={backupKind ?? 'admin-export'}
        busy={controller.busy === backupKind}
        errorCode={controller.errorCode}
        onClose={() => setBackupKind(null)}
        onSubmit={(passphrase) => {
          const operation =
            backupKind === 'admin-import'
              ? controller.importBackup(passphrase)
              : backupTeamId
                ? controller.exportBackup(backupTeamId, passphrase)
                : Promise.resolve(false)
          void operation.then((completed) => {
            if (!completed) return
            if (backupKind === 'admin-import') resetTeamScopedState()
            setNotice(backupKind === 'admin-import' ? 'adminBackupImported' : 'adminBackupExported')
            setBackupKind(null)
          })
        }}
      />
    </Stack>
  )
})
