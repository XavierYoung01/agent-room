import {describe,it,expect,vi} from 'vitest'
import {render,screen,fireEvent} from '@testing-library/react'
import {QueryClient,QueryClientProvider} from '@tanstack/react-query'
const api=vi.hoisted(()=>({readNativeRoomFile:vi.fn()}))
vi.mock('@/lib/app-context',()=>({useAppContext:()=>({api})}))
import {NativeRoomFilePreview} from './NativeRoomAgents'
describe('Markdown document preview',()=>{
 it('renders headings/tables/code safely and switches to source',async()=>{
  const text='# Document\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n```ts\nconst x=1\n```\n\n<script>window.bad=true</script>\n\n[bad](javascript:alert(1))'
  api.readNativeRoomFile.mockResolvedValue({success:true,content:btoa(text)})
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}})
  const {unmount}=render(<QueryClientProvider client={client}><NativeRoomFilePreview roomId="room" memberId="member" path="/tmp/doc.md" onClose={()=>{}}/></QueryClientProvider>)
  try{await screen.findByRole('heading',{name:'Document'});expect(screen.getByRole('table')).toBeTruthy();expect(screen.getByText('const x=1')).toBeTruthy();expect(document.querySelector('script')).toBeNull();expect(document.querySelector('a[href^="javascript:"]')).toBeNull()
   fireEvent.click(screen.getByRole('button',{name:'Source'}));expect(screen.queryByRole('heading',{name:'Document'})).toBeNull();expect(document.querySelector('pre')?.textContent).toBe(text)
   fireEvent.click(screen.getByRole('button',{name:'Preview'}));await screen.findByRole('heading',{name:'Document'})
  }finally{unmount();client.clear()}
 })
 it('keeps ordinary text as source',async()=>{
  api.readNativeRoomFile.mockResolvedValue({success:true,content:btoa('ordinary text')})
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}})
  const {unmount}=render(<QueryClientProvider client={client}><NativeRoomFilePreview roomId="room" memberId="member" path="/tmp/file.txt" onClose={()=>{}}/></QueryClientProvider>)
  try{await screen.findByText('ordinary text');expect(screen.queryByRole('button',{name:'Source'})).toBeNull()}finally{unmount();client.clear()}
 })
})
