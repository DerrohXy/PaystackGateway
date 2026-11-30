type Meta = Record<string, unknown>;
const out = (lvl: string, msg: string, meta?: Meta) =>
    console.log(
        JSON.stringify({ t: new Date().toISOString(), lvl, msg, ...meta }),
    );

export const log = {
    info: (msg: string, meta?: Meta) => out("info", msg, meta),
    warn: (msg: string, meta?: Meta) => out("warn", msg, meta),
    error: (msg: string, meta?: Meta) => out("error", msg, meta),
};
