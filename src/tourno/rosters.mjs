// WJC 2027, Dec 18 camp and team announcements. Retain the pool ID and stable skater IDs for existing rooms.
// Goalies are excluded. These are local roster identities, never provider IDs.
// Cross-checked against https://www.hockey.com/world-juniors/2027/players and updates below.
export const rosterId='wjc27-20261218'
const squads={
  // https://www.hockeycanada.ca/en-ca/news/roster-set-for-world-juniors-2027-wjc
  // https://www.nhl.com/news/calgary-flames-prospect-cole-reschny-named-canada-wjc-captain
  // https://www.nhl.com/news/topic/world-junior-championship/canada-2027-world-junior-championship-roster
  CAN:{
    F:[
      'Braeden Cootes', 'Maddox Dagenais', 'Caleb Desnoyers', 'Beckett Hamilton',
      'Tommy Lafrenière', 'Tynan Lawrence', 'Caleb Malhotra', 'Brady Martin',
      'Jack Nesbitt', 'Mathis Preston', 'Cole Reschny', 'Maddox Schultz',
      'Dima Zhilkin',
    ],
    D:[
      'Carson Carels', 'Landon DuPont', 'Ryan Lin', 'Brek Liske',
      'Cameron Reid', 'Daxon Rudolph', 'Keaton Verhoeff',
    ],
  },
  // https://www.czehockey.cz/novinky/10078-trener-jan-tomajko-zverejnil-nominaci-na-mistrovstvi-sveta-junioru-2027
  CZE:{
    F:[
      'Adam Benák', 'Vojtěch Čihař', 'Jakub Frolo', 'Jan Matouš Kucharčík',
      'Jakub Lev', 'Vít Macek', 'Václav Nestrašil', 'Adam Novotný',
      'Tomáš Poletín', 'Dominik Řípa', 'Viktor Šámal', 'Michal Šebesta',
      'Petr Tomek', 'Vít Záhejský',
    ],
    D:[
      'Vladimír Dravecký', 'Lukáš Kachlíř', 'Jiří Kamas', 'Matyáš Michálek',
      'Radim Mrtka', 'Ondřej Ruml', 'Jakub Vaněček', 'Teodor Vápeník',
    ],
  },
  // https://www.leijonat.fi/maajoukkueet/u20/2026-27/mm2027/u20-nuoret-leijonat-talla-joukkueella-mm-leirille
  FIN:{
    F:[
      'Paavo Fugleberg', 'Oscar Hemming', 'Atte Joki', 'Rasmus Kämäräinen',
      'Aapo Katavisto', 'Eetu Orpana', 'Jesse Pärssinen', 'Luca Santala',
      'Jere Somervuori', 'Oliver Suvanto', 'Anttoni Uronen', 'Matias Vanhanen',
      'Jeremi Virtanen', 'Max Westergård',
    ],
    D:[
      'Lasse Boelius', 'Lenni Kokkonen', 'Jesper Kotajärvi', 'Max Laatikainen',
      'Juho Piiparinen', 'Veeti Ruotsalainen', 'Julius Saari', 'Vertti Svensk',
    ],
  },
  // https://www.deb-online.de/2026/12/11/u20-mnner-nationalmannschaft-zweite-wm-vorbereitungsphase-in-cold-lake-beginnt/
  // https://www.nhl.com/de/news/u20-wm-deutschlands-vorlaeufiger-kader-steht
  GER:{
    F:[
      'Luis Becker', 'Max Calce', 'Gustavs Griva', 'Rihards Griva',
      'Nikita Knaus', 'Timo Kose', 'Tobias Krestan', 'Pepino Langmeier',
      'David Lewandowski', 'Maxim Schäfer', 'Elias Schneider', 'Jonas Schwarz',
      'Mateu Späth Mariscal', 'Lukas Steinhauser', 'Dustin Willhöft',
    ],
    D:[
      'Max Bleicher', 'Carlos Händel', 'Niclas Hempel', 'Fabio Kose',
      'Felix Krüger', 'Gordejs Radionovs', 'Gregor Stocker', 'Moritz Warnecke',
    ],
  },
  // https://www.lhf.lv/lv/jaunumi/juniori-dosies-uz-kanadu-zinami-ari-ziemelamerikas-kandidati
  LAT:{
    F:[
      'Magnuss Avotiņš', 'Rūdolfs Bērzkalns', 'Kārlis Flugins', 'Roberts Freidenfelds',
      'Martins Klaucāns', 'Andrejs Losāns', 'Roberts Naudiņš', 'Kristers Obuks',
      'Roberts Jānis Polis', 'Daniels Reidzāns', 'Stefans Rots', 'Daniels Serkins',
      'Kārlis Tamenieks', 'Davids Tarvids', 'Henrijs Ģirts Upenieks',
    ],
    D:[
      'Reinis Auziņš', 'Reinholds Circenis', 'Leonards Aleksandrs Grundmanis', 'Adrians Kļaviņš',
      'Herberts Laugalis', 'Ričards Lisovskis', 'Oskars Lūks', 'Rolands Naglis',
      'Krišjānis Sārts', 'Markuss Saviels',
    ],
  },
  // https://www.hockey.no/nyheter/2026/her-er-norges-tropp-til-u20-vm-i-canada
  // https://sportsbasen.no/ishockey-junior-vm-2027/
  NOR:{
    F:[
      'Niklas Aaram-Olsen', 'Niclas Kylevik Ekeland', 'Mikkel Eriksen', 'Jonas Frostestad Gulbrandsen',
      'Tor Elis Viking Hansson', 'Birk Hjelmås', 'Ola Hyldmo', 'August Jones-Nilsson',
      'Casper Kjølmoen', 'Tinus Luc Koblar', 'Mathias Wetlesen Lierhagen', 'Romeo Edvardsen Sørensen',
      'Tobias Aase Stensland', 'Linus Loob Trygg',
    ],
    D:[
      'Sondre Berg', 'Axel Eker Christoffersen', 'Noah Sandø Gagnås', 'Alexander Moltu Kiønig',
      'Fredrik Tunge Lunde', 'Marius Määttänen', 'Nils Sunde', 'Philip Tollefsen',
    ],
  },
  // https://www.sihf.ch/de/news/u20/20262027/schweizer-u20-nati-startet-mit-29-spielern-in-die-wm-vorbereitung-2026/
  // https://www.dailyfaceoff.com/news/2027-world-junior-preview-switzerland-roster-projection-scouting-reports
  SUI:{
    F:[
      'Niklas Aebli', 'Mike Aeschlimann', 'Thierry Andrey', 'Anton Besanidis',
      'Marc Bissig', 'Lionel Dedial', 'Flavien Etter', 'Noah Franzina',
      'Sol Fueter', 'Cyrill Henry', 'Jan Kneubühler', 'Elia Liniger',
      'Jonah Neuenschwander', 'Maxime Sauthier', 'Florian Schenk', 'Lars Steiner',
    ],
    D:[
      'Lou Bächler', 'Simon Bär', 'Finn Bichsel', 'Laurin Fuhrer',
      'Gaël Haas', 'Nik Lehmann', 'Luca Nappiot', 'Elia Pedrotti',
      'Guus van der Kaaij', 'Dennis van Gessel',
    ],
  },
  // https://spravy.stvr.sk/2026/11/rozdiely-boli-minimalne-rozhodovali-detaily-hokejova-dvadsiatka-pozna-nominaciu-do-zaverecnej-pripravy/
  // https://sportnet.sme.sk/spravy/hokej-slovensko-lisy-zranenie-ms-v-hokeji-do-20-rokov-2027/
  // Dec 22 cuts: https://sportnet.sme.sk/spravy/hokej-zaverecna-nominacia-slovensko-ms-u-20-2027/
  SVK:{
    F:[
      'Ivan Berčík', 'Lucian Bernat', 'Ján Chovan', 'Tomáš Chrenko',
      'Jakub Dubravík', 'Samuel Karšay', 'Timothy Kazda',
      'Ivan Matta', 'Samuel Murín', 'Adam Nemec',
      'Andreas Straka', 'Michal Svrček', 'Tobias Tomík', 'Lukáš Tomka',
    ],
    D:[
      'Michal Čapoš', 'Jakub Floriš', 'Adam Goljer', 'Adam Kalman',
      'Filip Kovalčík', 'Luka Radivojevič', 'Patrik Rusznyák', 'Patryk Zubek',
    ],
  },
  // https://www.swehockey.se/toppnyheter/haer-aer-juniorkronornas-trupp-till-jvm-2027
  // https://www.svt.se/sport/ishockey/beskedet-ola-palme-missar-jvm-karl-annborn-kallas-in
  SWE:{
    F:[
      'Morgan Anderberg', 'Alexander Command', 'Milton Gästrin', 'Eddie Genborg',
      'Gustav Hillström', 'Casper Juustovaara Karlsson', 'Viktor Klingsell', 'Loke Krantz',
      'David Lövgren', 'Bosse Meijer', 'Eric Nilson', 'Theo Stockselius',
      'Leo Sundqvist', 'Milan Sundström',
    ],
    D:[
      'Karl Annborn', 'Sascha Boumedienne', 'Axel Elofsson', 'Malte Gustafsson',
      'William Håkansson', 'Rocky Langvardt', 'Liam Pettersson', 'Oliwer Sjöström',
    ],
  },
  // https://teamusa.usahockey.com/worldjuniors2027-trainingcamp
  // https://www.dailyfaceoff.com/news/usa-charlie-trethewey-miss-2027-iihf-world-junior-championship-pittsburgh-penguins
  // https://www.nhl.com/news/usa-announces-roster-for-2027-world-junior-camp
  USA:{
    F:[
      'Mikey Berchild', 'Wyatt Cullen', 'Jack Hextall', 'JP Hurlbert',
      'Jacob Kvasnicka', 'Cole McKinney', 'LJ Mooney', 'Teddy Mutryn',
      'Sammy Nelson', 'Victor Plante', 'Cullen Potter', 'Brooks Rogowski',
      'Carter Sanderson', 'Mason West', 'Ethan Wyttenbach',
    ],
    D:[
      'Carter Amico', 'Asher Barnett', 'Sean Barnhill', 'Tommy Bleyl',
      'Henry Brzustewicz', 'Blake Fiddler', 'Chase Reid', 'Jacob Rombach',
      'Drew Schock',
    ],
  },
}

// Mix countries and positions through the auction list so auto-fill and bots
// do not exhaust the first country before moving on to the second.
export const roster=[]
function addRound(position,index){
  for(const [team,squad] of Object.entries(squads)){
    const name=squad[position][index]
    if(!name)continue
    const key=name.toLowerCase().normalize('NFD').replace(/\p{M}/gu,'').replaceAll('ø','o').replace(/[^a-z]+/g,'-')
    roster.push(Object.freeze({id:'wjc27-'+team+'-'+key,name,team,position}))
  }
}
const depth=Math.max(...Object.values(squads).map(s=>Math.max(Math.ceil(s.F.length/2),s.D.length)))
for(let i=0;i<depth;i++){
  addRound('F',2*i)
  addRound('F',2*i+1)
  addRound('D',i)
}
// Late additions follow the original draft pool. Norway #26 is a separate
// skater from Casper Kjølmoen, whose existing contracts retain their identity.
// https://www.iihf.com/tournaments/2027/iihf-world-junior-championship-2027/teams/nor
roster.push(Object.freeze({id:'wjc27-NOR-benjamin-ask-haglund',name:'Benjamin Ask Haglund',team:'NOR',position:'F'}))
if(roster.length!==229 || new Set(roster.map(p=>p.id)).size!==roster.length)throw new Error('Invalid WJC roster')
Object.freeze(roster)
