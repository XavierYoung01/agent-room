import {describe,it,expect,vi} from 'vitest'
import {render,screen,fireEvent} from '@testing-library/react'
import {QueryClient,QueryClientProvider} from '@tanstack/react-query'
const api=vi.hoisted(()=>({readNativeRoomFile:vi.fn(),download:vi.fn()}))
vi.mock('@/lib/app-context',()=>({useAppContext:()=>({api})}))
vi.mock('@/components/PdfFilePreview',()=>({PdfFilePreview:({fileName}:{fileName:string})=><div role="document">PDF: {fileName}</div>}))
vi.mock('@/lib/file-download',()=>({downloadBase64File:api.download}))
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

it('opens PDF as a document instead of displaying the binary fallback',async()=>{
 api.readNativeRoomFile.mockResolvedValue({success:true,content:btoa('%PDF-1.7')})
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}})
 const {unmount}=render(<QueryClientProvider client={client}><NativeRoomFilePreview roomId="room" memberId="member" path="/tmp/paper.pdf" onClose={()=>{}}/></QueryClientProvider>)
 try{expect(await screen.findByRole('document')).toHaveTextContent('PDF: paper.pdf');expect(screen.queryByText('Binary file. Use Download to open it.')).toBeNull();expect(screen.getByRole('button',{name:'Download'})).toBeTruthy()}finally{unmount();client.clear()}
})

it.each([
 ['paper.pdf','%PDF-1.7','application/pdf'],
 ['image.png','\x89PNG\r\n\x1a\n','image/png']
])('preserves native %s bytes and MIME in Download',async(filename,bytes,mime)=>{
 const content=btoa(bytes)
 api.readNativeRoomFile.mockResolvedValue({success:true,content})
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}})
 const {unmount}=render(<QueryClientProvider client={client}><NativeRoomFilePreview roomId="room" memberId="member" path={'/tmp/'+filename} onClose={()=>{}}/></QueryClientProvider>)
 try{fireEvent.click(await screen.findByRole('button',{name:'Download'}));expect(api.download).toHaveBeenLastCalledWith(filename,content,mime)}finally{unmount();client.clear()}
})
