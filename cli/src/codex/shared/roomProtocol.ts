import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { NATIVE_ROOM_INSTRUCTIONS } from '@/rooms/nativeInstructions'
import type { CodexAppServerClient } from '../codexAppServerClient'
import { z } from 'zod'

/** Resume overrides do not change an already loaded native thread. Such an
 * adoption could appear to work after inject_items, then lose Room rules at
 * compaction. Existing bound roots rejoin separately; a new binding must be cold. */
export async function assertRoomProtocolResumeIsCold(client: Pick<CodexAppServerClient, 'request'>,
    threadId: string): Promise<void> {
    let cursor: string | undefined
    const seen = new Set<string>()
    do {
        const page = z.object({ data: z.array(z.string()), nextCursor: z.string().nullish() }).parse(
            await client.request('thread/loaded/list', { cursor }))
        if (page.data.includes(threadId))
            throw new Error('This Codex conversation is already loaded; close its existing native client before joining Room so persistent instructions can be applied')
        cursor = page.nextCursor ?? undefined
        if (cursor && seen.has(cursor)) throw new Error('Cannot verify native instruction setup: repeated loaded-thread cursor')
        if (cursor) seen.add(cursor)
    } while (cursor)
}

/** Native cold resume retains old developer history even when new instructions
 * are supplied. Append one durable developer item, without starting a turn.
 * A lost acknowledgement is fenced rather than repeated on the next launch. */
export async function ensureRoomProtocol(client:Pick<CodexAppServerClient,'request'>,
    directory:string,hapiId:string,threadId:string):Promise<void> {
    const key=createHash('sha256').update(hapiId+'\0'+threadId+'\0'+NATIVE_ROOM_INSTRUCTIONS).digest('hex')
    await mkdir(directory,{recursive:true,mode:0o700})
    const path=join(directory,`room-protocol-${key}.json`)
    try {
        const prior=JSON.parse(await readFile(path,'utf8'))
        if(prior.state==='confirmed'&&prior.threadId===threadId&&prior.key===key)return
        throw new Error('Room instructions have an unconfirmed native insertion; inspect this attempt before resuming')
    } catch(error) {if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
    await writeFile(path,JSON.stringify({key,threadId,state:'pending'}),{flag:'wx',mode:0o600})
    await client.request('thread/inject_items',{threadId,items:[{type:'message',role:'developer',content:[{type:'input_text',text:NATIVE_ROOM_INSTRUCTIONS}]}]})
    const temporary=path+'.'+randomUUID()+'.tmp'
    await writeFile(temporary,JSON.stringify({key,threadId,state:'confirmed'}),{flag:'wx',mode:0o600})
    await rename(temporary,path)
}
