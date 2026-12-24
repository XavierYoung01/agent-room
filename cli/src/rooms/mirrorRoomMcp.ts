import {McpServer,type RegisteredTool} from '@modelcontextprotocol/sdk/server/mcp.js'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {ToolListChangedNotificationSchema} from '@modelcontextprotocol/sdk/types.js'
import {z} from 'zod'

/** Preserve Room tool changes across the extra HTTP -> stdio hop used by
 * Codex and Pi. A static stdio schema would otherwise mask Hub updates. */
export async function mirrorRoomMcpTools(server:McpServer,client:Client,allowedNames?:ReadonlySet<string>) {
    const registered=new Map<string,RegisteredTool>()
    let pending:Promise<void>|null=null,closed=false
    const refresh=():Promise<void>=>{
        if(pending)return pending
        pending=(async()=>{
            const tools=(await client.listTools()).tools.filter(tool=>tool.name.startsWith('room_') && (!allowedNames || allowedNames.has(tool.name)))
            if(closed)return
            const prepared=tools.map(tool=>{
                const schema=z.fromJSONSchema(tool.inputSchema as any) as z.ZodObject
                if(!(schema instanceof z.ZodObject))throw Error('Invalid Room MCP schema')
                return {tool,schema}
            })
            for(const [name,tool] of registered)if(!prepared.some(entry=>entry.tool.name===name)){tool.remove();registered.delete(name)}
            for(const {tool,schema} of prepared){
                const callback=async(args:Record<string,unknown>)=>{
                    try{return await client.callTool({name:tool.name,arguments:args}) as any}
                    catch(error){return {content:[{type:'text' as const,text:`Room tool unavailable: ${error instanceof Error?error.message:String(error)}`}],isError:true}}
                }
                const old=registered.get(tool.name)
                if(old)old.update({title:tool.title,description:tool.description,paramsSchema:schema.shape as any,annotations:tool.annotations,callback:callback as any,enabled:true})
                else registered.set(tool.name,server.registerTool<any,any>(tool.name,{title:tool.title,description:tool.description,inputSchema:schema as any,annotations:tool.annotations},callback))
            }
        })().finally(()=>{pending=null})
        return pending
    }
    client.setNotificationHandler(ToolListChangedNotificationSchema,async()=>{try{await refresh()}catch{/* Next list notification can recover; never replay tool calls. */}})
    await refresh()
    const close=server.close.bind(server)
    server.close=async()=>{closed=true;await client.close();await close()}
    return {refresh}
}
