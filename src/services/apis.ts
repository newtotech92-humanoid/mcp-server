import { google, type docs_v1, type drive_v3, type gmail_v1 } from "googleapis";
import type { OAuth2Client } from "../auth/oauth.js";

/** Factory seam so tool handlers can be tested with fake Google clients. */
export interface GoogleApis {
  gmail(auth: OAuth2Client): gmail_v1.Gmail;
  docs(auth: OAuth2Client): docs_v1.Docs;
  drive(auth: OAuth2Client): drive_v3.Drive;
}

export const defaultGoogleApis: GoogleApis = {
  gmail: (auth) => google.gmail({ version: "v1", auth }),
  docs: (auth) => google.docs({ version: "v1", auth }),
  drive: (auth) => google.drive({ version: "v3", auth }),
};
