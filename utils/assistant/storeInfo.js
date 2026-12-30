// Business facts the assistant may quote. Kept in one place so staff can
// correct them without touching the prompt logic. These are the same facts
// the original rule-based Ezzie bot (utils/chatbot.js) gave customers.

const BRANCHES = [
  { name: 'Belmont', phone: '+263 292 262568', area: 'Belmont, Bulawayo' },
  { name: 'Tongogara', phone: '+263 714 699 928', area: 'Tongogara, Bulawayo' },
  { name: 'Junkshop', phone: '+263 714 699 928', area: 'Junkshop, Bulawayo' },
  { name: 'Maphisa', phone: '+263 715 348 701', area: 'Maphisa' },
  { name: 'Esigodini 2', phone: '+263 718 450 335', area: 'Esigodini' },
  { name: 'Habane', phone: '+263 714 786 731', area: 'Habane' },
  { name: 'Mthwakazi', phone: '+263 714 761 636', area: 'Mthwakazi' },
  { name: 'Mswela', phone: '+263 777 487 698', area: 'Mswela' },
  { name: 'Filabusi Mainshop', phone: '+263 714 761 636', area: 'Filabusi' },
  { name: 'Gwanda VID', phone: '+263 712 290 774', area: 'Gwanda' },
  { name: 'Thobelani', phone: '+263 717 852 371', area: 'Thobelani' },
  { name: 'Gweru MMS', phone: '+263 71 583 0237', area: 'Gweru' },
  { name: 'Gweru EazyTools', phone: '+263 717 12 181', area: 'Gweru' }
];

const STORE_INFO = `
# Mineazy Mining Solutions — company facts

Mineazy is a Zimbabwean supplier of mining equipment, tools, spares and safety gear,
headquartered in Bulawayo, with 13 branches. Website: https://www.mineazy.co.zw
Main phone: +263 712 290 046. Sales: sales@mineazy.co.zw. Support: support@mineazy.co.zw.
Returns: returns@mineazy.co.zw.
Business hours: Monday–Friday 8:00–17:00, Saturday 8:00–12:00 (Zimbabwe time).
Product lines include mining equipment and machinery, safety equipment and PPE, engine parts
and spares, drilling supplies, crushing and processing equipment, welding and electrical
supplies, water pumps and HDPE fittings, bearings, bolts and nuts, workshop tools,
lubricants and chemicals. Customers are in mining, quarrying, construction, agriculture,
manufacturing and workshops.

## Branches
${BRANCHES.map(b => `- ${b.name} (${b.area}): ${b.phone}`).join('\n')}

## Prices
All prices are in US dollars. Website prices exclude VAT; quotations add VAT at 15.5%.
Prices can change; a quotation is valid for 30 days.

## Payment methods
- Paynow online at checkout: Visa, Mastercard, EcoCash, OneMoney, Telecash, InnBucks, Zimswitch
- Cash on delivery
- Bank transfer (order ships after payment is verified)
- Cash on collection at any branch

## Delivery
- Nationwide delivery across Zimbabwe.
- Standard delivery: 3–5 business days; free on orders over $100, otherwise a $5 flat rate.
- Express delivery: 1–2 business days, $15 flat rate, Bulawayo and Harare only.
- Free collection from any branch, usually ready within 24 hours.

## Returns and warranty
- Returns within 14 days of purchase, unused and in original packaging, with proof of purchase.
- Not returnable: custom orders, clearance items, used or worn safety equipment.
- To return: contact +263 712 290 046 for a Return Authorization Number, then bring or ship
  the item to a branch. Refunds take 5–7 days.
- Products carry the manufacturer's warranty (period varies by product). Warranty covers
  manufacturing defects, faulty materials and premature failure under normal use; not misuse,
  normal wear and tear or unauthorised modifications.

## Website links
- Shop: https://www.mineazy.co.zw/shop
- A product page: https://www.mineazy.co.zw/product/<product id>
- Cart and checkout: https://www.mineazy.co.zw/cart
- Customer orders (signed in): https://www.mineazy.co.zw/orders
- Contact page: https://www.mineazy.co.zw/contact
`.trim();

module.exports = { BRANCHES, STORE_INFO, SITE_URL: 'https://www.mineazy.co.zw' };
