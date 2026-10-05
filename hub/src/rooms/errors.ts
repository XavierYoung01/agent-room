export class RoomNotFoundError extends Error {}
export class RoomConflictError extends Error {
    constructor(message: string, readonly current?: unknown) {
        super(message)
    }
}
export class RoomAuthorizationError extends Error {}
export class RoomValidationError extends Error {}

