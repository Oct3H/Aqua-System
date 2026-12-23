// Run on an extracted Electron build copy, before signing the distributable.
// Build-only dependencies: resedit 3.1.1 and pe-library 2.0.3.
import {readFileSync, writeFileSync} from 'node:fs';
import {Data, NtExecutable, NtExecutableResource, Resource} from 'resedit';

const [target, icon, version = '1.0.0'] = process.argv.slice(2);
if (!target || !icon || !/^\d+\.\d+\.\d+$/.test(version)) {
  throw Error('Usage: node brand-windows.mjs <Aqua System.exe> <Aqua.ico> [1.0.0]');
}
const name = 'Aqua System';
const exe = NtExecutable.from(readFileSync(target));
const resources = NtExecutableResource.from(exe);
const icons = Data.IconFile.from(readFileSync(icon)).icons.map(item => item.data);
const groups = Resource.IconGroupEntry.fromEntries(resources.entries);
const versions = Resource.VersionInfo.fromEntries(resources.entries);
if (!icons.length || !groups.length || !versions.length) throw Error('Missing Electron resources');

for (const {id, lang} of groups) {
  Resource.IconGroupEntry.replaceIconsForResource(resources.entries, id, lang, icons);
}
for (const info of versions) {
  for (const locale of info.getAllLanguagesForStringValues()) {
    info.setFileVersion(version, locale.lang);
    info.setProductVersion(version, locale.lang);
    info.setStringValues(locale, {
      ProductName: name, FileDescription: name, CompanyName: name,
      InternalName: name, OriginalFilename: name + '.exe',
    });
  }
  info.outputToResourceEntries(resources.entries);
}
resources.outputResource(exe);
writeFileSync(target, Buffer.from(exe.generate()));
