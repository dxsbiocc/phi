import {
  SCROLL_UNROLL_TIMEOUT,
  ScrollUnrollDownTransition
} from '../../../components/ScrollUnrollTransition'
import { MOTION_EASE_OUT, MOTION_POPOVER_ENTER_MS } from '../../../lib/motionTokens'
import { GLASS_BACKDROP } from '../../../minimalTheme/tokens'
import {
  ANIMATED_LIST_VIEWPORT_STYLE,
  ANIMATED_LIST_VIEWPORT_SX,
  useAnimatedList
} from '../../../lib/useAnimatedList'
import { homeCopy } from '../lib/homeCopy'
import { useUiLanguage } from '../../../lib/i18n'
import { memo, useRef, useState } from 'react'
import {
  Box,
  Button,
  Divider,
  ListItemIcon,
  ListItemText,
  Menu,
  MenuItem,
  Typography
} from '@mui/material'
import { alpha, type Theme } from '@mui/material/styles'
import { PhiIcons } from '../../../icons'
import { composerPopupGlassStyles } from '../../../components/chat/composerControlStyles'
import { preloadNewProjectDialog } from '../../../lib/app-shell/sidePanelPreload'
import type { Project } from '../../../types'

const projectChipSx = (theme: Theme): Record<string, unknown> => {
  const dark = theme.palette.mode === 'dark'
  return {
    minHeight: 36,
    maxWidth: 220,
    px: 1.25,
    color: 'text.secondary',
    textTransform: 'none',
    backdropFilter: GLASS_BACKDROP.medium,
    WebkitBackdropFilter: GLASS_BACKDROP.medium,
    bgcolor: alpha(theme.palette.background.paper, dark ? 0.26 : 0.42),
    backgroundClip: 'padding-box',
    border: 1,
    borderColor: dark
      ? alpha(theme.palette.common.white, 0.14)
      : alpha(theme.palette.common.black, 0.09),
    borderRadius: 999,
    boxShadow: 1,
    '&:hover': {
      bgcolor: alpha(theme.palette.background.paper, dark ? 0.36 : 0.56)
    }
  }
}

const PROJECT_MENU_SLOTS = { transition: ScrollUnrollDownTransition } as const
const PROJECT_MENU_ANCHOR_ORIGIN = { vertical: 'bottom', horizontal: 'left' } as const
const PROJECT_MENU_TRANSFORM_ORIGIN = { vertical: 'top', horizontal: 'left' } as const
const PROJECT_MENU_LIST_SLOT = { sx: { py: 0.5 } } as const

const projectMenuPaperSx = (theme: Theme): Record<string, unknown> => {
  const dark = theme.palette.mode === 'dark'
  return {
    '&&': {
      mt: 1,
      width: 256,
      maxWidth: 'calc(100vw - 24px)',
      borderRadius: '16px',
      ...composerPopupGlassStyles(theme),
      transformOrigin: '50% 0%'
    },
    '& .MuiMenuItem-root': {
      mx: 0.75,
      my: 0.25,
      borderRadius: 1.5,
      transition: 'background-color 140ms ease'
    },
    '& .MuiMenuItem-root:hover': {
      bgcolor: dark
        ? alpha(theme.palette.common.white, 0.09)
        : alpha(theme.palette.common.black, 0.05)
    },
    '& .MuiMenuItem-root.Mui-selected': {
      bgcolor: alpha(theme.palette.primary.main, dark ? 0.2 : 0.12)
    },
    '& .MuiMenuItem-root.Mui-selected:hover': {
      bgcolor: alpha(theme.palette.primary.main, dark ? 0.28 : 0.18)
    }
  }
}

const PROJECT_MENU_PAPER_SLOT = { sx: projectMenuPaperSx } as const

const menuLabelSlot = {
  primary: {
    sx: {
      fontSize: '0.8125rem',
      fontWeight: 700,
      lineHeight: 1.4,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap'
    }
  }
} as const

function projectServerLabel(project: Project): string | null {
  return project.location.kind === 'ssh'
    ? (project.remoteHostAlias ?? homeCopy.serverUnavailable)
    : null
}

function ProjectChoice({
  project,
  selected,
  onSelect
}: {
  project: Project
  selected: boolean
  onSelect: () => void
}): React.JSX.Element {
  const isRemote = project.location.kind === 'ssh'
  const ProjectIcon = isRemote ? PhiIcons.settings.remoteExecution : PhiIcons.entity.folder
  const serverLabel = projectServerLabel(project)

  return (
    <MenuItem
      data-phi-animated-row="true"
      selected={selected}
      onClick={onSelect}
      sx={{ fontSize: '0.8125rem' }}
    >
      <ListItemIcon sx={{ minWidth: 32, color: 'text.secondary' }}>
        <ProjectIcon size={18} aria-hidden="true" />
      </ListItemIcon>
      <ListItemText primary={project.name} slotProps={menuLabelSlot} sx={{ minWidth: 0 }} />
      {serverLabel ? (
        <Typography
          variant="caption"
          color="text.secondary"
          noWrap
          title={serverLabel}
          sx={{ maxWidth: 88, ml: 0.75, flexShrink: 1 }}
        >
          {serverLabel}
        </Typography>
      ) : null}
    </MenuItem>
  )
}

function ProjectMenuListContent({
  active,
  projects,
  selectedProject,
  onSelectProject,
  onNewProject,
  onClose
}: {
  active: boolean
  projects: Project[]
  selectedProject: Project | null
  onSelectProject: (projectId: string | null) => void
  onNewProject: () => void
  onClose: () => void
}): React.JSX.Element {
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  useAnimatedList(viewportRef, {
    contentRef,
    resetKey: projects.length,
    animation: 'fade',
    fadeSize: 28,
    disabled: !active
  })

  return (
    <Box
      ref={viewportRef}
      data-phi-animated-list="true"
      style={ANIMATED_LIST_VIEWPORT_STYLE}
      sx={{
        position: 'relative',
        maxHeight: 'min(360px, calc(100vh - 32px))',
        overflowX: 'hidden',
        overflowY: 'auto',
        scrollbarWidth: 'none',
        '&::-webkit-scrollbar': { display: 'none' },
        ...ANIMATED_LIST_VIEWPORT_SX
      }}
    >
      <Box ref={contentRef}>
        {projects.map((project) => (
          <ProjectChoice
            key={project.id}
            project={project}
            selected={project.id === selectedProject?.id}
            onSelect={() => {
              onSelectProject(project.id)
              onClose()
            }}
          />
        ))}
        {projects.length > 0 ? (
          <Divider
            sx={{
              my: 0.5,
              borderColor: (theme) =>
                theme.palette.mode === 'dark'
                  ? alpha(theme.palette.common.white, 0.1)
                  : alpha(theme.palette.common.black, 0.08)
            }}
          />
        ) : null}
        <MenuItem
          data-phi-animated-row="true"
          onPointerEnter={preloadNewProjectDialog}
          onFocus={preloadNewProjectDialog}
          onClick={() => {
            onClose()
            onNewProject()
          }}
        >
          <ListItemIcon sx={{ minWidth: 28 }}>
            <PhiIcons.action.add size={16} />
          </ListItemIcon>
          <ListItemText primary={homeCopy.newProject} slotProps={menuLabelSlot} />
        </MenuItem>
      </Box>
    </Box>
  )
}

export const HomeProjectMenu = memo(function HomeProjectMenu({
  projects,
  selectedProject,
  disabled,
  onSelectProject,
  onNewProject
}: {
  projects: Project[]
  selectedProject: Project | null
  disabled: boolean
  onSelectProject: (projectId: string | null) => void
  onNewProject: () => void
}): React.JSX.Element {
  useUiLanguage()
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const [open, setOpen] = useState(false)
  const close = (): void => setOpen(false)
  const handleToggle = (event: React.MouseEvent<HTMLElement>): void => {
    if (open) {
      setOpen(false)
      return
    }
    setAnchor(event.currentTarget)
    setOpen(true)
  }
  const menuMounted = !disabled && (open || anchor !== null)
  const SelectedProjectIcon =
    selectedProject?.location.kind === 'ssh'
      ? PhiIcons.settings.remoteExecution
      : selectedProject
        ? PhiIcons.entity.folder
        : PhiIcons.nav.projects
  const selectedServerLabel = selectedProject ? projectServerLabel(selectedProject) : null
  const selectedProjectTitle = selectedProject
    ? `${selectedProject.name}${selectedServerLabel ? ` · ${selectedServerLabel}` : ''}`
    : undefined

  return (
    <>
      <Button
        size="small"
        color="inherit"
        disabled={disabled}
        onPointerEnter={preloadNewProjectDialog}
        onFocus={preloadNewProjectDialog}
        onPointerDown={preloadNewProjectDialog}
        onClick={handleToggle}
        title={selectedProjectTitle}
        aria-label={selectedServerLabel ? selectedProjectTitle : undefined}
        startIcon={<SelectedProjectIcon sx={{ fontSize: 16 }} />}
        endIcon={
          <PhiIcons.action.expand
            sx={{
              fontSize: 14,
              transform: open ? 'rotate(180deg)' : 'rotate(0deg)',
              transition: `transform ${MOTION_POPOVER_ENTER_MS}ms ${MOTION_EASE_OUT}`,
              '@media (prefers-reduced-motion: reduce)': { transition: 'none' }
            }}
          />
        }
        sx={projectChipSx}
      >
        <Box
          component="span"
          sx={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        >
          {selectedProject?.name ?? homeCopy.chooseProject}
        </Box>
      </Button>
      {menuMounted ? (
        <Menu
          anchorEl={anchor}
          open={open && Boolean(anchor)}
          onClose={close}
          slots={PROJECT_MENU_SLOTS}
          transitionDuration={SCROLL_UNROLL_TIMEOUT}
          anchorOrigin={PROJECT_MENU_ANCHOR_ORIGIN}
          transformOrigin={PROJECT_MENU_TRANSFORM_ORIGIN}
          slotProps={{
            transition: {
              onExited: () => setAnchor(null)
            },
            paper: PROJECT_MENU_PAPER_SLOT,
            list: PROJECT_MENU_LIST_SLOT
          }}
        >
          <ProjectMenuListContent
            active={open}
            projects={projects}
            selectedProject={selectedProject}
            onSelectProject={onSelectProject}
            onNewProject={onNewProject}
            onClose={close}
          />
        </Menu>
      ) : null}
    </>
  )
})
