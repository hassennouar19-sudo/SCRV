// Names saved in the database in one language only (subscription formulas, specialities, team plans):
// dbName(name, lang) returns the translation of a KNOWN name; a name added by the administrator that is not listed here is shown as typed.
// To translate a new one, add a line: [ [spellings saved in the database], {fr, en, ar, zh, es} ]
(function(){
  const norm=s=>String(s||'').normalize('NFD').replace(/[\u0300-\u036f\u064b-\u065f]/g,'').toLowerCase().replace(/[^a-z0-9+\u0621-\u064a]+/g,' ').trim();
  const LIST=[
    [['Dépannage uniquement'],{fr:'Dépannage uniquement',en:'Breakdown service only',ar:'خدمة الإصلاح فقط',zh:'仅道路救援',es:'Solo asistencia en avería'}],
    [['Dépannage + pièces au prix d’achat'],{fr:'Dépannage + pièces au prix d’achat',en:'Breakdown service + parts at purchase price',ar:'الإصلاح + قطع الغيار بسعر الشراء',zh:'道路救援 + 配件按进价',es:'Asistencia + repuestos a precio de compra'}],
    [['Dépannage + pièces au prix d’achat + remorquage'],{fr:'Dépannage + pièces au prix d’achat + remorquage',en:'Breakdown service + parts at purchase price + towing',ar:'الإصلاح + قطع الغيار بسعر الشراء + القطر',zh:'道路救援 + 配件按进价 + 拖车',es:'Asistencia + repuestos a precio de compra + remolque'}],
    [['قطع الغيار للشاحنات والحافلات بسعر الشراء'],{fr:'Pièces pour camions et bus au prix d’achat',en:'Truck and bus parts at purchase price',ar:'قطع الغيار للشاحنات والحافلات بسعر الشراء',zh:'卡车和客车配件按进价',es:'Repuestos para camiones y autobuses a precio de compra'}],
    [['Auto electric','Car electrical','Auto electrician'],{fr:'Électricité automobile',en:'Auto electrician',ar:'كهربائي سيارات',zh:'汽车电工',es:'Electricista de automóviles'}],
    [['Car mechanic','Car Mechanical'],{fr:'Mécanique automobile',en:'Car mechanic',ar:'ميكانيكي سيارات',zh:'汽车机修',es:'Mecánico de automóviles'}],
    [['Heavy mechanic','Lord Mechanical'],{fr:'Mécanique poids lourds',en:'Heavy vehicle mechanic',ar:'ميكانيكي آليات ثقيلة',zh:'重型车机修',es:'Mecánico de vehículos pesados'}],
    [['Dépannage'],{fr:'Dépannage',en:'Roadside assistance',ar:'إصلاح الأعطال',zh:'道路救援',es:'Asistencia en carretera'}],
    [['Pièce de rechange','Pièces de rechange','Spare parts'],{fr:'Pièces de rechange',en:'Spare parts',ar:'قطع الغيار',zh:'汽车配件',es:'Repuestos'}],
    [['1 mois'],{fr:'1 mois',en:'1 month',ar:'شهر واحد',zh:'1个月',es:'1 mes'}],
    [['3 mois'],{fr:'3 mois',en:'3 months',ar:'3 أشهر',zh:'3个月',es:'3 meses'}],
    [['12 mois'],{fr:'12 mois',en:'12 months',ar:'12 شهرًا',zh:'12个月',es:'12 meses'}]
  ];
  const MAP=new Map();
  for(const [names,tr] of LIST)for(const n of names)MAP.set(norm(n),tr);
  window.dbName=(raw,lang)=>{const tr=MAP.get(norm(raw));return tr?(tr[lang]||tr.fr):String(raw||'')};
})();
