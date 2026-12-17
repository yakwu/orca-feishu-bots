import { Box, Callout, IconButton, read, Row, set, Text, type OrcaNode } from 'orca'
import { tr } from '../i18n'
import { noticeAtom } from './state'

export function NoticeBanner() {
  const notice = read(noticeAtom)
  return notice ? (
    <Callout tone={notice.tone} icon={notice.tone === 'danger' ? 'error' : 'check'}>
      <Row justify="between" align="center" gap="xs">
        <Text size="xs">{notice.text}</Text>
        <IconButton icon="close" label={tr('Dismiss', '关闭提示')} size="xs" variant="ghost" onPress={() => set(noticeAtom, null)} />
      </Row>
    </Callout>
  ) : null
}

export function Subpage(props: { header: OrcaNode; children?: OrcaNode }) {
  return (
    <Box height="100%" minHeight={0}>
      <Box grow minHeight={0} gap="sm">
        <Box shrink={false}>{props.header}</Box>
        <Box grow minHeight={0} scroll="y" gap="sm">
          <NoticeBanner />
          {props.children}
        </Box>
      </Box>
    </Box>
  )
}
