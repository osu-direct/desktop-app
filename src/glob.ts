import * as path from 'path';
import * as fs from 'fs';
import Database from 'better-sqlite3';
import { isWindows } from "./platform.js";

export const configFolder = path.join(isWindows ? process.env['LOCALAPPDATA']! : path.join(process.env['HOME']!, ".config"), "osudirect");
if (!fs.existsSync(configFolder)) fs.mkdirSync(configFolder);

export const dbFile = new Database(path.join(configFolder, "osudirect.db"));
dbFile.pragma('journal_mode = WAL');