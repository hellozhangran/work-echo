import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Memory } from '../lib/types.js'
import { FakeApiError, STATUS, installServer, renderApp } from './test-server.js'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const fromChat: Memory = {
  id: 'm1',
  shortId: '5c1e09ab',
  content: '周报按项目分组',
  source: 'agent',
  sessionId: 's1',
  createdAt: '2026-03-02T09:21:00.000Z',
  updatedAt: '2026-03-02T09:21:00.000Z',
}

const manual: Memory = {
  id: 'm2',
  shortId: '9d02e4f1',
  content: '负责账务服务的退款模块',
  source: 'user',
  sessionId: null,
  createdAt: '2026-03-01T08:00:00.000Z',
  updatedAt: '2026-03-01T08:00:00.000Z',
}

describe('记忆页', () => {
  it('列表:内容、来源(对话 / 手动)、短 id;对话里保存的带来源会话链接;导航高亮', async () => {
    installServer({
      'GET /api/status': () => STATUS,
      'GET /api/memories': () => [fromChat, manual],
    })
    const { container } = renderApp('/memory')
    expect(await screen.findByText('周报按项目分组')).toBeTruthy()
    const rows = [...container.querySelectorAll('.mem-list li')]
    expect(rows).toHaveLength(2)
    expect(rows[0]?.querySelector('.tag')?.textContent).toBe('对话')
    expect(rows[0]?.textContent).toContain('mem:5c1e09ab')
    expect(rows[0]?.querySelector('a.link')?.getAttribute('href')).toBe('/chat/s1')
    expect(rows[1]?.querySelector('.tag')?.textContent).toBe('手动')
    expect(rows[1]?.querySelector('a.link')).toBeNull()
    expect(container.querySelector('.stats')?.textContent).toContain('2')
    expect(container.querySelector('.topbar nav a.on')?.textContent).toBe('记忆')
  })

  it('空状态:说明记忆是什么、怎么产生', async () => {
    installServer({ 'GET /api/status': () => STATUS, 'GET /api/memories': () => [] })
    renderApp('/memory')
    expect(await screen.findByText('还没有记忆')).toBeTruthy()
    expect(screen.getByText(/在对话里说一条偏好/)).toBeTruthy()
  })

  it('新增:提交去掉首尾空白的内容,成功后清空输入框并刷新列表;空内容不能提交', async () => {
    const list: Memory[] = []
    const server = installServer({
      'GET /api/status': () => STATUS,
      'GET /api/memories': () => [...list],
      'POST /api/memories': (call) => {
        const created = { ...manual, content: (call.body as { content: string }).content }
        list.push(created)
        return created
      },
    })
    renderApp('/memory')
    const input = (await screen.findByLabelText('新增一条')) as HTMLTextAreaElement
    const submit = screen.getByRole('button', { name: '添加' }) as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    fireEvent.change(input, { target: { value: '  负责账务服务的退款模块 ' } })
    expect(screen.getByText('14 / 500 字')).toBeTruthy()
    fireEvent.click(submit)
    await waitFor(() => expect(server.of('POST', '/api/memories')).toHaveLength(1))
    expect(server.of('POST', '/api/memories')[0]).toMatchObject({
      headers: { 'Content-Type': 'application/json' },
      body: { content: '负责账务服务的退款模块' },
    })
    expect(await screen.findByText('负责账务服务的退款模块')).toBeTruthy()
    expect(input.value).toBe('')
  })

  it('新增失败(如已满):显示原因,输入的内容保留', async () => {
    installServer({
      'GET /api/status': () => STATUS,
      'GET /api/memories': () => [],
      'POST /api/memories': () => {
        throw new FakeApiError('conflict', '记忆已满(上限 200 条)')
      },
    })
    renderApp('/memory')
    const input = (await screen.findByLabelText('新增一条')) as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: '多出来的一条' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    expect((await screen.findByRole('alert')).textContent).toContain('记忆已满')
    expect(input.value).toBe('多出来的一条')
  })

  it('行内修改:保存调 PATCH 并刷新;取消不发请求', async () => {
    let current = manual
    const server = installServer({
      'GET /api/status': () => STATUS,
      'GET /api/memories': () => [current],
      'PATCH /api/memories/m2': (call) => {
        current = { ...current, content: (call.body as { content: string }).content }
        return current
      },
    })
    renderApp('/memory')
    fireEvent.click(await screen.findByRole('button', { name: '修改' }))
    const editor = screen.getByRole('textbox', { name: '修改记忆内容' }) as HTMLTextAreaElement
    expect(editor.value).toBe('负责账务服务的退款模块')
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('textbox', { name: '修改记忆内容' })).toBeNull()
    expect(server.of('PATCH', '/api/memories/m2')).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: '修改' }))
    fireEvent.change(screen.getByRole('textbox', { name: '修改记忆内容' }), {
      target: { value: '负责账务服务的退款与对账模块 ' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(server.of('PATCH', '/api/memories/m2')).toHaveLength(1))
    expect(server.of('PATCH', '/api/memories/m2')[0]?.body).toEqual({
      content: '负责账务服务的退款与对账模块',
    })
    expect(await screen.findByText('负责账务服务的退款与对账模块')).toBeTruthy()
    expect(screen.queryByRole('textbox', { name: '修改记忆内容' })).toBeNull()
  })

  it('删除要点两下(二次确认);失败显示原因', async () => {
    let list = [fromChat, manual]
    const server = installServer({
      'GET /api/status': () => STATUS,
      'GET /api/memories': () => [...list],
      'DELETE /api/memories/m1': () => {
        list = [manual]
        return { deleted: true }
      },
      'DELETE /api/memories/m2': () => {
        throw new FakeApiError('not_found', '找不到短 id 为 m2 的记忆', 404)
      },
    })
    renderApp('/memory')
    const [first] = await screen.findAllByRole('button', { name: '删除' })
    fireEvent.click(first as HTMLElement)
    expect(server.of('DELETE', '/api/memories/m1')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }))
    await waitFor(() => expect(server.of('DELETE', '/api/memories/m1')).toHaveLength(1))
    await waitFor(() => expect(screen.queryByText('周报按项目分组')).toBeNull())

    fireEvent.click(screen.getByRole('button', { name: '删除' }))
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }))
    expect((await screen.findByRole('alert')).textContent).toContain('找不到')
  })

  it('列表加载失败:显示原因', async () => {
    installServer({
      'GET /api/status': () => STATUS,
      'GET /api/memories': () => {
        throw new FakeApiError('internal', '库打不开', 500)
      },
    })
    renderApp('/memory')
    expect(await screen.findByText(/库打不开/)).toBeTruthy()
  })
})
