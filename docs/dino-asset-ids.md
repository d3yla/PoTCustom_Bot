# Dinosaur AssetIDs and group slot settings

AssetIDs are the internal names the game uses in `Game.ini` (for `GroupSlotSizeOverrides`, `CurveOverrides` and similar). The list comes from the curve override index at nexlinkcore.com, read on 2026-11-15, and matches the `DinoAssetID` the game server reports for the creatures seen on CARNAGE SURVIVAL so far. A modded creature only exists on a server that has its mod installed, and mods released after that date will not be listed.

## Group slots

In `Game.ini` on the game server (stop the server before editing):

```ini
[/Script/PathOfTitans.IGameMode]
MaxGroupSize=10

[/Script/PathOfTitans.IGameSession]
GroupSlotSizeOverrides=(DinoAssetID="Tyrannosaurus",GroupSize=5)
GroupSlotSizeOverrides=(DinoAssetID="AsylumFelinae",GroupSize=2)
```

`MaxGroupSize` is the total number of slots a group can hold. Each `GroupSlotSizeOverrides` line says how many of those slots one creature of that kind takes up; one line per creature, under the `IGameSession` header. A creature with no line keeps the game's (or its mod's) own slot size.

## Seen on CARNAGE SURVIVAL (12)

| AssetID | Shown in game as |
| --- | --- |
| `AbsentiaAga` | Agathaumas |
| `Achillobator` | Achillobator |
| `ArazoaAcro` | Acrocanthosaurus |
| `AsylumFelinae` | Asylum Feline |
| `Camptosaurus` | Camptosaurus |
| `DivineDryo` | Dryosaurus |
| `EALeviathan` | Leviathan |
| `IgnisBristlewing` | Bristlewing |
| `Miragaia` | Miragaia |
| `PTArgent` | Argentinosaurus |
| `PTTherizinosaurus` | Therizinosaurus |
| `Stegosaurus` | Stegosaurus |

## Base game (39)

`Achillobator`, `Albertaceratops`, `Alioramus`, `Allosaurus`, `Amargasaurus`, `Anodontosaurus`, `Barsboldia`, `Camptosaurus`, `Ceratosaurus`, `Concavenator`, `Daspletosaurus`, `Deinocheirus`, `Deinonychus`, `Eotriceratops`, `Eurhinosaurus`, `Hatzegopteryx`, `Iguanodon`, `Kaiwhekea`, `Kentrosaurus`, `Lambeosaurus`, `Latenivenatrix`, `Leedsichthys`, `Megalania`, `Metriacanthosaurus`, `Microraptor`, `Miragaia`, `Pachycephalosaurus`, `Pycnonemosaurus`, `Rhamphorhynchus`, `Sarcosuchus`, `Spinosaurus`, `Stegosaurus`, `Struthiomimus`, `Styracosaurus`, `Suchomimus`, `Thalassodromeus`, `Tylosaurus`, `Tyrannosaurus`, `Tyrannotitan`

## Modded, by mod team (143)

**Absentia:** `AbsentiaAcro`, `AbsentiaAga`

**Ancient Gods:** `Camarasaurus`

**Ancient Monster:** `AMCerataspida`, `AMDankanaptera`, `AMMadrehorn`, `AMMoraquile`, `AMThalasrex`, `DJCCeratosaurus`

**Arazoa:** `ArazoaAcro`, `ArazoaHimalaya`, `ArazoaLivy`, `ArazoaProg`, `ArazoaTropeo`, `ArazoaXiph`, `EADominus`, `EADracoviper`, `EAGriffin`, `EANasuto`, `EASmilodon`

**Archetypes:** `Dunkleosteus`, `Gigantoraptor`, `Hibber`, `Ocepech`, `Squalicorax`

**Isle of Asylum:** `AsylumCougar`, `AsylumDeer`, `AsylumFelinae`, `AsylumGiraffe`, `AsylumKitty`, `AsylumRhino`, `AsylumUrsa`, `AsylumWolf`

**Aurora Artifex:** `AURMehytkeiser`

**Cenozoic Timelines:** `CTAndrewsarchus`, `CTAnkylorhiza`

**Clayton's Mods:** `CAno`, `CCrabCrit`, `CCubensis`, `CDonut`, `CRock`, `CTrex`

**CRL Studios:** `EuhelopusCRL`

**David Rosa:** `DavidRosaPachyrhino`, `DRKaprosuchus`

**Dinosauria:** `DinosauriaBrachi`, `DinosauriaCama`, `DinosauriaDiplodocus`

**Divine Beasts:** `CretaceousKryptops`, `DivineAcroRedux`, `DivineAmp`, `DivineAnnectens`, `DivineCarchar`, `DivineCompy`, `DivineDeino`, `DivineDryo`, `DivineGiga`, `DivineHalsz`, `DivineHeli`, `DivineInos`, `DivineMosa`, `DivineMutta`, `DivineOrca`, `DivineRegalis`, `DivineShoni`, `DivineSuzou`, `DivineZhuch`, `TGBSalamander`, `VelocciRaptor`

**El Reptileano:** `ERCarcharodontosaurus`

**Ex Argilla:** `BeringiaMammothC`, `EAAnt`, `EAGigarachne`, `ExABista`, `ExAGlowplume`

**Feilong:** `EoTLC`

**Great:** `DTriceratops`, `ExArchelon`, `GDiplocaulus`, `GTenontosaurus`

**In Ventum:** `ExAAllo`

**Isla Nycta:** `Nyctatyrannus`

**Isle of Myths:** `IoMSkyshroud`, `Spearcrest`

**JFD:** `JFDAriocoloradensis`, `JFDDagilis`, `JFDPgracilis`, `JFDTtanneri`

**K-23:** `Celenai`

**KTO:** `KTODeino`, `KTODiplocaulus`, `KTODrypto`, `KTONanuq`, `KTOPachyrhino`, `KTOTorvo`, `KTOYang`

**Marvelous Mods:** `PlayableSnake`

**Meridian Mods:** `SovereignEnigmosaurus`

**Mesozoic Monsters:** `MMLisowicia`

**Pandora:** `Ichtyovenator`, `Pteranodon`, `Raptor`

**P&D's Menagerie:** `PDPentaceratops`

**Prehistoric Expanse:** `PXParaceratherium`

**Primal Wrath:** `PWCeratosaurus`, `PWDimetrodon`, `PWDimetrodonMilleri`, `PWPachyrhinosaurus`, `PWSaurophaganax`

**Primordial Tyrants:** `IgnisBristlewing`, `IgnisNoviana`, `IgnisOphis`, `PTApatosaurus`, `PTArgent`, `PTAustroraptor`, `PTCarno`, `PTDilophosaurus`, `PTGiga`, `PTKelenken`, `PTLurdusaurus`, `PTMaip`, `PTMaipVamp`, `PTParasaurolophus`, `PTPeloroplites`, `PTPsittacosaurus`, `PTQuetzalcoatlus`, `PTSachicasaurus`, `PTTherizinosaurus`, `PTTorvosaurus`, `PTTorvosaurusDetonation`, `PTTyrannosaurus`, `PTUtahraptor`, `PTYunnano`, `PTYutyrannus`

**Rogue Creations:** `EALeviathan`

**Sappho's Garden:** `SapphoDasp`

**Tales From The Bayou:** `BayouBrachiosaurus`

**The Crimson Isle:** `CrimsonCryo`

**Titanus Constructus:** `Ampelosaurus`, `TCCitipati`

**TSG:** `TSGBonapartenykus`, `TSGDesmatosuchus`

**UMT:** `UMTSuuwassea`
