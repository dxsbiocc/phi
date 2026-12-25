import type { PhiTool } from '../engine/types'

import {
  MAX_DELIVERABLE_CANDIDATES,
  type PresentedFile,
  type PresentedFileRejection
} from '../../../shared/presentedFileTypes'

import { errorMessage } from '../../../shared/errorCodes'
export type PresentFilesRequest = {
  runtimeSessionId: string
  toolCallId: string
  files: unknown
}

export function buildPresentFilesTool(
  runtimeSessionId: string,
  deliver: (request: PresentFilesRequest) => Promise<{
    files: PresentedFile[]
    rejected?: PresentedFileRejection[]
  }>
): PhiTool {
  return {
    name: 'present_files',
    label: 'Present Files',
    description: `Declare the most important existing local result files as final deliverables for the user. Use this for separate reports, figures, notebooks, or data tables, and for a new script, program or other standalone file the user asked you to create, usually 1–2 files and at most ${MAX_DELIVERABLE_CANDIDATES}. Files must already exist inside this conversation’s workspace. This records links to the current files; it does not copy or upload their contents. Do not call it for edits to existing code already shown in the file-change summary or for intermediate files.`,
    site: 'host',
    loadMode: 'essential',
    parameters: {
      type: 'object',
      required: ['files'],
      properties: {
        files: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_DELIVERABLE_CANDIDATES,
          items: {
            type: 'object',
            required: ['path'],
            properties: {
              path: {
                type: 'string',
                description: 'Existing workspace-relative or absolute file path.'
              },
              description: {
                type: 'string',
                maxLength: 160,
                description: 'Short description shown to the user (at most 160 characters).'
              }
            }
          }
        }
      }
    },
    approval: 'read',
    async execute(toolCallId, params) {
      try {
        const record =
          params && typeof params === 'object' ? (params as Record<string, unknown>) : {}
        const result = await deliver({ runtimeSessionId, toolCallId, files: record.files })
        if (!Array.isArray(result.files)) throw new Error('File delivery returned no files')
        const rejected = result.rejected ?? []
        const lines = [
          ...result.files.map((file) => `Presented ${JSON.stringify(file.displayPath)}`),
          ...rejected.map((file) => `Not presented ${JSON.stringify(file.path)}: ${file.reason}`)
        ]
        return {
          content: [
            {
              type: 'text',
              text: lines.join('\n') || 'No files were presented'
            }
          ],
          details: {
            kind: 'presented_files',
            files: result.files,
            ...(rejected.length ? { rejected } : {})
          },
          ...(result.files.length === 0 ? { isError: true } : {})
        }
      } catch (error) {
        return {
          content: [{ type: 'text', text: errorMessage(error) }],
          isError: true
        }
      }
    }
  }
}
