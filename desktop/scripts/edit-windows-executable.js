const fs = require("fs");
const path = require("path");
const { NtExecutable, NtExecutableResource } = require("pe-library");
const ResEdit = require("resedit");
const packageJson = require("../package.json");

const APP_VERSION = packageJson.version;
const WINDOWS_VERSION = `${APP_VERSION}.0`;
const PRODUCT_NAME = packageJson.build.productName;

function updateVersionInfo(entries) {
  const versionInfos = ResEdit.Resource.VersionInfo.fromEntries(entries);
  if (versionInfos.length === 0) {
    throw new Error("The packaged executable does not contain version information.");
  }

  versionInfos.forEach((versionInfo) => {
    versionInfo.setFileVersion(WINDOWS_VERSION);
    versionInfo.setProductVersion(WINDOWS_VERSION);
    const languages = versionInfo.getAllLanguagesForStringValues();
    const language = languages[0] || { lang: 1033, codepage: 1200 };
    versionInfo.setStringValues(language, {
      CompanyName: "GS002",
      FileDescription: PRODUCT_NAME,
      FileVersion: APP_VERSION,
      InternalName: PRODUCT_NAME,
      OriginalFilename: `${PRODUCT_NAME}.exe`,
      ProductName: PRODUCT_NAME,
      ProductVersion: APP_VERSION
    });
    versionInfo.outputToResourceEntries(entries);
  });
}

function updateIcon(entries, iconPath) {
  const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(iconPath));
  const iconGroups = ResEdit.Resource.IconGroupEntry.fromEntries(entries);
  const targets = iconGroups.length > 0
    ? iconGroups.map((group) => ({ id: group.id, lang: group.lang }))
    : [{ id: 1, lang: 1033 }];

  targets.forEach((target) => {
    ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
      entries,
      target.id,
      target.lang,
      iconFile.icons.map((item) => item.data)
    );
  });
}

module.exports = async function editWindowsExecutable(context) {
  if (context.electronPlatformName !== "win32") {
    return;
  }

  const executablePath = path.join(context.appOutDir, `${PRODUCT_NAME}.exe`);
  const iconPath = path.join(context.packager.projectDir, "assets", "sticky-lupin.ico");
  const executable = NtExecutable.from(fs.readFileSync(executablePath));
  const resources = NtExecutableResource.from(executable);

  updateIcon(resources.entries, iconPath);
  updateVersionInfo(resources.entries);
  resources.outputResource(executable);
  fs.writeFileSync(executablePath, Buffer.from(executable.generate()));
  console.log(`Updated Windows resources: ${executablePath}`);
};
