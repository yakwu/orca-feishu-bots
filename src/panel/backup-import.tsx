// Compact Config Backup & Import view (excludes App Secret; warns about private Webhook URLs).
import { tr } from '../i18n'
import { parseAndValidateConfigBackup } from '../core/config-backup'
import { errText } from '../core/utils'
import { Button, Callout, Card, CodeView, read, Row, Stack, Text, Textarea } from 'orca'
import type { BotProfileSnapshot } from '../types'
import {
  busyAtom,
  clearExportedBackup,
  clearImportDraft,
  draftsAtom,
  exportedBackupJsonAtom,
  formatImportSummary,
  generateConfigBackup,
  importErrorAtom,
  importResultAtom,
  saveConfigBackupFile,
  setActiveTab,
  submitImportConfig,
  updateImportJsonDraft
} from './state'

// Reproduce validation details from the failed draft without retrying the import.
function importFailureMessage(draft: string): string {
  try {
    parseAndValidateConfigBackup(draft)
  } catch (error) {
    return errText(error)
  }
  return tr('Could not save the imported configuration. Try again.', '无法保存导入的配置，请重试。')
}

export function BackupImportView(props: { bots: readonly BotProfileSnapshot[] }) {
  const busy = read(busyAtom)
  const exportedJson = read(exportedBackupJsonAtom)
  const { importJson: importDraft, restored } = read(draftsAtom)
  const importResult = read(importResultAtom)
  const importError = read(importErrorAtom)

  return (
    <Stack gap="sm">
      <Text size="xs" muted>{tr('The backup includes private webhook URLs. Keep it safe. App Secrets are excluded.', '导出 JSON 包含 Webhook 路由 URL（请妥善保管），不含 App Secret。')}</Text>

      <Card title={tr('Export configuration', '导出配置')}>
        <Stack gap="sm">
          {props.bots.length === 0 ? (
            <Text size="xs" muted>{tr('No bot configurations to export.', '当前暂无可导出的机器人配置。')}</Text>
          ) : (
            <Row gap="xs" wrap>
              <Button size="xs" variant="outline" icon="download" disabled={busy} onPress={generateConfigBackup}>
                {exportedJson ? tr('Regenerate backup', '重新生成备份') : tr('Generate JSON backup', '生成备份 JSON')}
              </Button>
              {exportedJson ? (
                <>
                  <Button size="xs" variant="outline" icon="file-text" disabled={busy} onPress={saveConfigBackupFile}>{tr('Save file', '保存文件')}</Button>
                  <Button size="xs" variant="ghost" disabled={busy} onPress={clearExportedBackup}>{tr('Collapse', '收起')}</Button>
                </>
              ) : null}
            </Row>
          )}
          {exportedJson ? (
            <CodeView label={tr('Backup JSON (copy to clipboard)', '配置备份 JSON（可直接复制）')} language="json" code={exportedJson} maxHeight="md" wrap />
          ) : null}
        </Stack>
      </Card>

      <Card title={tr('Import configuration', '导入配置')}>
        <Stack gap="sm">
          {restored.import ? <Text size="xs" muted>{tr('Import draft restored.', '已恢复上次未提交的导入草稿。')}</Text> : null}
          <Textarea
            label={tr('Paste backup JSON', '粘贴备份 JSON')}
            value={importDraft}
            placeholder={'{\n  "schemaVersion": 1,\n  "includesAppSecrets": false,\n  "bots": [...]\n}'}
            rows={6}
            disabled={busy}
            onChange={updateImportJsonDraft}
          />
          {importError ? <Callout tone="danger" icon="error"><Text size="xs">{importFailureMessage(importDraft)}</Text></Callout> : null}
          {importResult ? (
            <Callout
              tone={importResult.needsAppSecret > 0 ? 'warning' : 'success'}
              icon={importResult.needsAppSecret > 0 ? 'warning' : 'check'}
            >
              <Row justify="between" align="center" gap="xs" wrap>
                <Text size="xs">{formatImportSummary(importResult)}</Text>
                <Button size="xs" variant="outline" onPress={() => setActiveTab('bots')}>{tr('View bots', '查看机器人')}</Button>
              </Row>
            </Callout>
          ) : null}
          <Row justify="end" gap="xs">
            <Button size="xs" variant="ghost" disabled={busy || (!importDraft.trim() && !importError && !importResult)} onPress={clearImportDraft}>
              {tr('Clear', '清空')}
            </Button>
            <Button size="xs" variant="solid" tone="accent" icon="upload" disabled={busy || !importDraft.trim()} onPress={submitImportConfig}>
              {tr('Import configuration', '导入配置')}
            </Button>
          </Row>
        </Stack>
      </Card>
    </Stack>
  )
}
