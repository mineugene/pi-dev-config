# NuGet

Commands for [update-dependencies](./SKILL.md). Run from the solution or
project directory.

## Findings

- Vulnerabilities: `dotnet list package --vulnerable --include-transitive`.
- Deprecations: `dotnet list package --deprecated --include-transitive`.
- Outdated: `dotnet list package --outdated --include-transitive`. Add
  `--highest-minor` or `--highest-patch` to bound the ceiling for `compatible`.
- Parent chain: `dotnet nuget why <project> <package>` (.NET 9 SDK and later);
  otherwise read `obj/project.assets.json`.

## Moves

- Direct: `dotnet add <project> package <name> --version <version>`. With
  Central Package Management, edit the `PackageVersion` in
  `Directory.Packages.props` instead.
- Parent upgrade (ladder rung 1): update the parent the same way, then
  `dotnet restore` and re-run the vulnerable list.
- `compatible` ceiling: the newest version with the same major.

## Pin

Prefer Central Package Management with transitive pinning. In
`Directory.Packages.props`:

```xml
<PropertyGroup>
  <ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally>
  <CentralPackageTransitivePinningEnabled>true</CentralPackageTransitivePinningEnabled>
</PropertyGroup>
<ItemGroup>
  <PackageVersion Include="<transitive>" Version="<fixed-version>" />
</ItemGroup>
```

Without Central Package Management, add a direct `PackageReference` to the
fixed version in the project that needs it (ladder rung 4).

Run `dotnet restore`, then re-run the vulnerable list to confirm.
