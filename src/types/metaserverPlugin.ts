// ---------------------------------------------------------------------------------------
// Myth II metaserver plugin (webadmin/metaserverPlugin.ts) -
// ---------------------------------------------------------------------------------------

/** The editable parts of a metaserver plugin: `name` is the plugin name without the version (the header
 * name and the download's file name are both `<name> v<version>`), `url` the header's archive url, `version` its version short, and `host`
 * the metaserver the client connects to (`host[:port]`, string 11 of the `inms` string list). */
export interface MetaserverPluginSettings {
  name: string;
  url: string;
  version: number;
  host: string;
}

/** One 64-byte tag entry of a tag file's table, as metaserverPlugin.ts locates it. */
export interface PluginTagEntry {
  /** File offset of the entry itself (0x80 + 64 * index). */
  entryOffset: number;
  group: string;
  id: string;
  /** File offset and length of the tag's data. */
  offset: number;
  size: number;
}

/** The template plugin's bytes, or why there are none. */
export type PluginTemplate = { bytes: Buffer } | { error: string };
