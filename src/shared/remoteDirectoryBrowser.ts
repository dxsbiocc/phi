/** Directory browsing and folder creation before a remote project has been registered. */
export interface RemoteDirectoryListRequest {
  hostProfileId: string
  path: string
}

export interface RemoteDirectoryListing {
  hostProfileId: string
  /** Physical absolute directory returned by the selected SSH host. */
  path: string
  directories: Array<{ name: string; path: string }>
  truncated: boolean
}

export interface RemoteDirectoryCreateRequest {
  hostProfileId: string
  parentPath: string
  name: string
}

export interface RemoteDirectoryCreateResult {
  hostProfileId: string
  /** Physical absolute directory of the parent on the selected SSH host. */
  parentPath: string
  /** Physical absolute directory created on the selected SSH host. */
  path: string
  name: string
}
