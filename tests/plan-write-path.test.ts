import assert from 'node:assert/strict'
import test from 'node:test'

import { normalizePlanWritePath } from '../src/main/agent/plan/model/plan-write-path'

test('canonicalizes equivalent relative write declarations and valid absolute project paths', () => {
  for (const path of [
    'src/result.csv',
    './src//result.csv/',
    'src\\result.csv',
    'src/./result.csv',
    '/project/src/result.csv',
    '/project//src/./result.csv'
  ]) {
    assert.equal(normalizePlanWritePath(path, '/project'), 'src/result.csv', path)
  }
  assert.equal(
    normalizePlanWritePath('C:\\PROJECT\\src\\result.csv', 'c:/project'),
    'src/result.csv'
  )
  assert.equal(normalizePlanWritePath('C:/src/result.csv', 'C:/'), 'src/result.csv')
  assert.equal(normalizePlanWritePath('/project/foo', '/'), 'project/foo')
})

test('rejects invalid, root-alias, drive-relative and outside-project write declarations', () => {
  for (const path of [
    '',
    '.',
    './',
    '././',
    'src/../result.csv',
    '../other',
    'C:result.csv',
    'nul\0file',
    '/project',
    '/project/',
    '/project/.',
    '/project-sibling/result.csv'
  ]) {
    assert.equal(normalizePlanWritePath(path, '/project'), undefined, path)
  }
  assert.equal(normalizePlanWritePath('C:/project/other.csv', 'D:/project'), undefined)
  assert.equal(normalizePlanWritePath('C:/project/other.csv', 'C:project'), undefined)
  assert.equal(normalizePlanWritePath('/project/result.csv'), undefined)
})

test('historic relative project-root aliases may be recovered as whole-project metadata only', () => {
  assert.equal(normalizePlanWritePath('././', undefined, { allowLegacyRootAlias: true }), '.')
  assert.equal(normalizePlanWritePath('../', undefined, { allowLegacyRootAlias: true }), undefined)
  assert.equal(
    normalizePlanWritePath('/project/', '/project', { allowLegacyRootAlias: true }),
    undefined
  )
})
