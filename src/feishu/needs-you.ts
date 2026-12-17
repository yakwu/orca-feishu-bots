import { tr } from '../i18n'
import { truncateRunes } from './cards'

export interface Decision {
  question: string
  replies?: { label: string; recommended?: boolean }[]
}

export interface Question {
  number: number
  title: string
  context: string
  decisions: Decision[]
}

const plain = (content: string) => ({ tag: 'plain_text', content })
const paragraph = (content: string) => ({ tag: 'div', text: plain(content) })
const callback = (choice?: number) => [{ type: 'callback', value: { action: 'needs-you', choice } }]

export function questionCard(item: Question, status?: string, answers?: string[]) {
  const elements: object[] = []
  if (status) elements.push(paragraph(status))
  if (!status && item.context) elements.push(paragraph(truncateRunes(item.context, 480)))
  const fields: object[] = []
  item.decisions.forEach(({ question, replies }, index) => {
    const label = item.decisions.length > 1 ? String(index + 1) + '. ' + question : question
    if (status) {
      if (answers) elements.push(paragraph(label + '\n✓ ' + truncateRunes(answers[index], 500)))
      return
    }
    if (item.decisions.length === 1 && replies?.length) {
      elements.push(paragraph(label))
      replies.forEach((reply, choice) => elements.push({
        tag: 'button', text: plain(reply.label), type: reply.recommended ? 'primary' : 'default',
        behaviors: callback(choice)
      }))
      return
    }
    const name = 'q' + index
    fields.push(paragraph(label))
    if (replies?.length) {
      fields.push({
        tag: 'select_static', name, width: 'fill', required: true, placeholder: plain(tr('Choose', '请选择')),
        options: replies.map((reply, i) => ({
          text: plain(reply.label + (reply.recommended ? tr(' (recommended)', '（推荐）') : '')), value: String(i)
        }))
      })
    } else {
      fields.push({ tag: 'input', name, width: 'fill', required: true, placeholder: plain(tr('Your reply', '输入回复')) })
    }
  })
  if (fields.length) {
    fields.push({
      tag: 'button', name: 'submit', type: 'primary', form_action_type: 'submit',
      text: plain(tr('Submit', '确认提交')), behaviors: callback()
    })
    elements.push({ tag: 'form', name: 'answers', elements: fields })
  }
  return {
    schema: '2.0', config: { update_multi: true },
    header: { title: plain('#' + item.number + ' · ' + truncateRunes(item.title, 120)) },
    body: { elements }
  }
}
