import {
  LocalKernelPackageError,
  readKernelManifest,
  verifyKernelArtifactFile
} from '../local-package'
import { RemoteKernelError, type KernelBuildManifest, type KernelBuildManifestFile } from './types'

export interface ResolvedKernelBuild {
  readonly directory: string
  readonly manifest: KernelBuildManifest
  readonly kernel: KernelBuildManifestFile
  readonly native: KernelBuildManifestFile
}

export async function readKernelBuild(directory: string): Promise<ResolvedKernelBuild> {
  try {
    const loaded = await readKernelManifest({ directory, target: 'linux-x64' })
    return {
      directory: loaded.directory,
      manifest: loaded.manifest as KernelBuildManifest,
      kernel: loaded.kernel,
      native: loaded.native
    }
  } catch (error) {
    if (error instanceof LocalKernelPackageError) {
      throw new RemoteKernelError('INVALID_MANIFEST', error.message, { cause: error })
    }
    throw error
  }
}

export async function verifyKernelBuildFile(
  build: ResolvedKernelBuild,
  file: KernelBuildManifestFile
): Promise<string> {
  try {
    return await verifyKernelArtifactFile(build.directory, file, { requireExecutable: false })
  } catch (error) {
    throw new RemoteKernelError(
      'HASH_MISMATCH',
      `Local kernel artifact failed verification: ${file.name}.`,
      { cause: error instanceof LocalKernelPackageError ? error.cause : error }
    )
  }
}
