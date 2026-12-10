// The app's screens, taken from the route names in the site's own JavaScript
// bundle (see capture/how-it-works.md): sales, purchases, stock, accounting,
// people, payments and settings. Each screen is described once and the list,
// form and detail pages are generated from that description.

const personNames = [
  'عبدالله الحربي', 'سارة العتيبي', 'محمد القحطاني', 'نورة الشمري', 'خالد الدوسري',
  'ريم الغامدي', 'فهد السبيعي', 'هند المطيري', 'سلطان الزهراني', 'لمى العنزي',
];
const companyNames = [
  'مؤسسة النخبة التجارية', 'شركة الأفق للمقاولات', 'مصنع الرياض للبلاستيك', 'مؤسسة رواد التقنية',
  'شركة البحر الأحمر للشحن', 'متجر الواحة', 'مجموعة الدرة القابضة', 'مؤسسة البناء الحديث',
];
const itemNames = [
  'خدمة استشارية', 'جهاز عرض', 'تدريب احترافي', 'مادة أولية', 'حبر طابعة', 'دعم فني سنوي',
  'رخصة برنامج', 'راتب شهر', 'خدمة تركيب', 'معدات مكتبية',
];
const cityNames = ['الرياض', 'جدة', 'الدمام', 'مكة المكرمة', 'المدينة المنورة', 'الخبر'];

function pick(list, i) {
  return list[i % list.length];
}

function day(i, monthShift = 0) {
  const d = new Date(Date.UTC(2025, 8 + monthShift, 1));
  d.setUTCDate(((i * 7) % 27) + 1);
  return d.toISOString().slice(0, 10);
}

export const statusTones = {
  مدفوعة: 'ok',
  معتمدة: 'ok',
  نشط: 'ok',
  مكتمل: 'ok',
  'غير مدفوعة': 'warn',
  'قيد المراجعة': 'warn',
  'مدفوعة جزئيا': 'info',
  مسودة: 'info',
  ملغاة: 'bad',
  مرفوضة: 'bad',
  متوقف: 'bad',
};

export const groups = [
  { id: 'main', ar: 'الرئيسية', en: 'Main' },
  { id: 'sales', ar: 'المبيعات', en: 'Sales' },
  { id: 'purchases', ar: 'المشتريات', en: 'Purchases' },
  { id: 'stock', ar: 'المنتجات والمخزون', en: 'Products & stock' },
  { id: 'parties', ar: 'العملاء والموردون', en: 'Customers & suppliers' },
  { id: 'accounting', ar: 'المحاسبة', en: 'Accounting' },
  { id: 'hr', ar: 'الموارد البشرية', en: 'Human resources' },
  { id: 'payments', ar: 'المدفوعات', en: 'Payments' },
  { id: 'settings', ar: 'الإعدادات', en: 'Settings' },
];

const money = (k, ar, en) => ({ k, ar, en, type: 'money' });
const text = (k, ar, en) => ({ k, ar, en, type: 'text' });
const date = (k, ar, en) => ({ k, ar, en, type: 'date' });

function status(options) {
  return { k: 'status', ar: 'الحالة', en: 'Status', type: 'status', options };
}

export const entities = [
  // ---------------------------------------------------------------- المبيعات
  {
    key: 'invoices',
    path: '/invoices',
    ar: 'فواتير المبيعات',
    en: 'Sales invoices',
    group: 'sales',
    code: 'INV',
    desc: 'إصدار ومتابعة فواتير البيع الضريبية للعملاء.',
    descEn: 'Issue and follow up tax invoices sent to customers.',
    fields: [
      text('number', 'رقم الفاتورة', 'Invoice no.'),
      { k: 'customer', ar: 'العميل', en: 'Customer', type: 'select', source: 'companies' },
      date('date', 'التاريخ', 'Date'),
      date('due', 'تاريخ الاستحقاق', 'Due date'),
      money('total', 'الإجمالي', 'Total'),
      { k: 'vat', ar: 'ضريبة القيمة المضافة', en: 'VAT', type: 'percent' },
      status(['مدفوعة', 'غير مدفوعة', 'مدفوعة جزئيا', 'ملغاة']),
    ],
  },
  {
    key: 'price-list',
    path: '/price-list',
    ar: 'قوائم الأسعار',
    en: 'Price lists',
    group: 'sales',
    code: 'PRL',
    desc: 'قوائم أسعار جاهزة تُطبق على العملاء أو على المنتجات.',
    descEn: 'Ready price lists applied to customers or products.',
    fields: [
      text('number', 'رقم القائمة', 'List no.'),
      text('name', 'اسم القائمة', 'List name'),
      { k: 'items', ar: 'عدد المنتجات', en: 'Items', type: 'number' },
      money('total', 'قيمة القائمة', 'List value'),
      date('date', 'تاريخ الإنشاء', 'Created'),
      status(['نشط', 'متوقف']),
    ],
  },
  {
    key: 'prices-offers',
    path: '/prices-offers',
    ar: 'عروض الأسعار',
    en: 'Quotations',
    group: 'sales',
    code: 'QTN',
    desc: 'عروض أسعار للعملاء قابلة للتحويل إلى فاتورة.',
    descEn: 'Customer quotations that can be turned into an invoice.',
    fields: [
      text('number', 'رقم العرض', 'Quote no.'),
      { k: 'customer', ar: 'العميل', en: 'Customer', type: 'select', source: 'companies' },
      date('date', 'التاريخ', 'Date'),
      date('due', 'تاريخ الانتهاء', 'Valid until'),
      money('total', 'الإجمالي', 'Total'),
      status(['مسودة', 'قيد المراجعة', 'معتمدة', 'مرفوضة']),
    ],
  },
  {
    key: 'return-invoices',
    path: '/return-invoices',
    ar: 'مرتجعات المبيعات',
    en: 'Sales returns',
    group: 'sales',
    code: 'RTN',
    desc: 'إشعارات دائنة تُصدرها للعميل عند إرجاع بضاعة.',
    descEn: 'Credit notes issued when a customer returns goods.',
    fields: [
      text('number', 'رقم المرتجع', 'Return no.'),
      { k: 'customer', ar: 'العميل', en: 'Customer', type: 'select', source: 'companies' },
      date('date', 'التاريخ', 'Date'),
      money('total', 'القيمة', 'Amount'),
      { k: 'reason', ar: 'السبب', en: 'Reason', type: 'text' },
      status(['مدفوعة', 'قيد المراجعة', 'ملغاة']),
    ],
  },
  {
    key: 'pos-list',
    path: '/pos-list',
    ar: 'نقاط البيع',
    en: 'Points of sale',
    group: 'sales',
    code: 'POS',
    desc: 'أجهزة نقاط البيع المرتبطة بالمستودعات.',
    descEn: 'Point-of-sale terminals linked to warehouses.',
    fields: [
      text('name', 'اسم الجهاز', 'Terminal name'),
      { k: 'store', ar: 'المستودع', en: 'Warehouse', type: 'select', source: 'stores' },
      { k: 'branch', ar: 'الفرع', en: 'Branch', type: 'select', source: 'branches' },
      date('date', 'تاريخ الربط', 'Linked on'),
      status(['نشط', 'متوقف']),
    ],
  },
  {
    key: 'shifts',
    path: '/shifts',
    ar: 'الورديات',
    en: 'Shifts',
    group: 'sales',
    code: 'SHF',
    desc: 'ورديات الكاشير ومبالغ الإغلاق.',
    descEn: 'Cashier shifts and closing amounts.',
    fields: [
      text('number', 'رقم الوردية', 'Shift no.'),
      { k: 'employee', ar: 'الكاشير', en: 'Cashier', type: 'select', source: 'people' },
      date('date', 'التاريخ', 'Date'),
      money('opening', 'الرصيد الافتتاحي', 'Opening'),
      money('closing', 'رصيد الإغلاق', 'Closing'),
      status(['مكتمل', 'نشط']),
    ],
  },

  // -------------------------------------------------------------- المشتريات
  {
    key: 'purchases',
    path: '/Purchases',
    ar: 'فواتير المشتريات',
    en: 'Purchase invoices',
    group: 'purchases',
    code: 'PUR',
    desc: 'فواتير الموردين المسجلة على المنشأة.',
    descEn: 'Supplier invoices recorded for the business.',
    fields: [
      text('number', 'رقم الفاتورة', 'Invoice no.'),
      { k: 'supplier', ar: 'المورد', en: 'Supplier', type: 'select', source: 'suppliers' },
      date('date', 'التاريخ', 'Date'),
      date('due', 'تاريخ الاستحقاق', 'Due date'),
      money('total', 'الإجمالي', 'Total'),
      status(['مدفوعة', 'غير مدفوعة', 'مدفوعة جزئيا', 'ملغاة']),
    ],
  },
  {
    key: 'order-purchase',
    path: '/order-purchase',
    ar: 'أوامر الشراء',
    en: 'Purchase orders',
    group: 'purchases',
    code: 'ORD',
    desc: 'طلبات شراء تُرسل للمورد قبل الاستلام.',
    descEn: 'Purchase orders sent to a supplier before delivery.',
    fields: [
      text('number', 'رقم الأمر', 'Order no.'),
      { k: 'supplier', ar: 'المورد', en: 'Supplier', type: 'select', source: 'suppliers' },
      date('date', 'التاريخ', 'Date'),
      money('total', 'القيمة', 'Amount'),
      status(['مسودة', 'قيد المراجعة', 'معتمدة', 'مرفوضة']),
    ],
  },

  // -------------------------------------------------------- المنتجات والمخزون
  {
    key: 'products',
    path: '/products',
    ar: 'المنتجات',
    en: 'Products',
    group: 'stock',
    code: 'PRD',
    desc: 'كتالوج المنتجات والخدمات مع الأسعار والضريبة.',
    descEn: 'Catalogue of goods and services with prices and tax.',
    fields: [
      text('code', 'رمز المنتج', 'SKU'),
      { k: 'name', ar: 'اسم المنتج', en: 'Product', type: 'select', source: 'items' },
      { k: 'category', ar: 'التصنيف', en: 'Category', type: 'select', source: 'categories' },
      money('price', 'سعر البيع', 'Price'),
      { k: 'qty', ar: 'الكمية المتاحة', en: 'In stock', type: 'number' },
      status(['نشط', 'متوقف']),
    ],
  },
  {
    key: 'product-category',
    path: '/product-category',
    ar: 'تصنيفات المنتجات',
    en: 'Product categories',
    group: 'stock',
    code: 'CAT',
    desc: 'تصنيفات تُستخدم لتنظيم كتالوج المنتجات.',
    descEn: 'Categories used to organise the product catalogue.',
    fields: [
      text('name', 'اسم التصنيف', 'Category'),
      { k: 'parent', ar: 'التصنيف الأعلى', en: 'Parent', type: 'text' },
      { k: 'count', ar: 'عدد المنتجات', en: 'Products', type: 'number' },
      status(['نشط', 'متوقف']),
    ],
  },
  {
    key: 'warehouses',
    path: '/warehouses',
    ar: 'المستودعات',
    en: 'Warehouses',
    group: 'stock',
    code: 'WHS',
    desc: 'مواقع تخزين الكميات وأرصدتها.',
    descEn: 'Storage locations and their balances.',
    fields: [
      text('name', 'اسم المستودع', 'Warehouse'),
      { k: 'branch', ar: 'الفرع', en: 'Branch', type: 'select', source: 'branches' },
      { k: 'city', ar: 'المدينة', en: 'City', type: 'select', source: 'cities' },
      { k: 'qty', ar: 'إجمالي الكمية', en: 'Total quantity', type: 'number' },
      status(['نشط', 'متوقف']),
    ],
  },
  {
    key: 'inventory',
    path: '/inventory',
    ar: 'الجرد',
    en: 'Stock counts',
    group: 'stock',
    code: 'INV',
    desc: 'عمليات جرد تسجل الفرق بين الكمية الدفترية والفعلى.',
    descEn: 'Counts that record book versus physical quantity.',
    fields: [
      text('number', 'رقم الجرد', 'Count no.'),
      { k: 'store', ar: 'المستودع', en: 'Warehouse', type: 'select', source: 'stores' },
      date('date', 'التاريخ', 'Date'),
      { k: 'diff', ar: 'فرق الكمية', en: 'Difference', type: 'number' },
      status(['مكتمل', 'مسودة']),
    ],
  },
  {
    key: 'transfer-store',
    path: '/transfer-store',
    ar: 'تحويل بين المستودعات',
    en: 'Stock transfers',
    group: 'stock',
    code: 'TRF',
    desc: 'نقل كميات من مستودع إلى آخر.',
    descEn: 'Moving quantities from one warehouse to another.',
    fields: [
      text('number', 'رقم التحويل', 'Transfer no.'),
      { k: 'from', ar: 'من مستودع', en: 'From', type: 'select', source: 'stores' },
      { k: 'to', ar: 'إلى مستودع', en: 'To', type: 'select', source: 'stores' },
      date('date', 'التاريخ', 'Date'),
      { k: 'qty', ar: 'الكمية', en: 'Quantity', type: 'number' },
      status(['مكتمل', 'مسودة']),
    ],
  },
  {
    key: 'measure-units',
    path: '/measure-units',
    ar: 'وحدات القياس',
    en: 'Units of measure',
    group: 'stock',
    code: 'UOM',
    desc: 'وحدات مثل الحبة والكرتون والكيلو.',
    descEn: 'Units such as piece, box or kilogram.',
    fields: [
      text('name', 'اسم الوحدة', 'Unit'),
      text('short', 'الرمز', 'Short name'),
      { k: 'ratio', ar: 'معامل التحويل', en: 'Ratio', type: 'number' },
      status(['نشط', 'متوقف']),
    ],
  },

  // --------------------------------------------------- العملاء والموردون
  {
    key: 'customers',
    path: '/customers',
    ar: 'العملاء',
    en: 'Customers',
    group: 'parties',
    code: 'CUS',
    desc: 'بيانات العملاء وأرصدة حساباتهم.',
    descEn: 'Customer records and their balances.',
    fields: [
      text('name', 'اسم العميل', 'Customer'),
      { k: 'phone', ar: 'رقم الجوال', en: 'Mobile', type: 'phone' },
      { k: 'email', ar: 'البريد الإلكتروني', en: 'Email', type: 'email' },
      { k: 'city', ar: 'المدينة', en: 'City', type: 'select', source: 'cities' },
      money('balance', 'الرصيد', 'Balance'),
      status(['نشط', 'متوقف']),
    ],
  },
  {
    key: 'suppliers',
    path: '/suppliers',
    ar: 'الموردون',
    en: 'Suppliers',
    group: 'parties',
    code: 'SUP',
    desc: 'بيانات الموردين والالتزامات تجاههم.',
    descEn: 'Supplier records and what is owed to them.',
    fields: [
      text('name', 'اسم المورد', 'Supplier'),
      { k: 'phone', ar: 'رقم الجوال', en: 'Mobile', type: 'phone' },
      { k: 'email', ar: 'البريد الإلكتروني', en: 'Email', type: 'email' },
      { k: 'city', ar: 'المدينة', en: 'City', type: 'select', source: 'cities' },
      money('balance', 'الرصيد', 'Balance'),
      status(['نشط', 'متوقف']),
    ],
  },

  // -------------------------------------------------------------- المحاسبة
  {
    key: 'accounts',
    path: '/accounts',
    ar: 'دليل الحسابات',
    en: 'Chart of accounts',
    group: 'accounting',
    code: 'ACC',
    desc: 'شجرة الحسابات التي تُسجل عليها القيود.',
    descEn: 'The account tree every entry is posted to.',
    fields: [
      text('code', 'رقم الحساب', 'Account no.'),
      text('name', 'اسم الحساب', 'Account'),
      { k: 'type', ar: 'نوع الحساب', en: 'Type', type: 'select', source: 'accountTypes' },
      money('balance', 'الرصيد', 'Balance'),
      status(['نشط', 'متوقف']),
    ],
  },
  {
    key: 'Journal-Entry-Lines',
    path: '/Journal-Entry-Lines',
    ar: 'قيود اليومية',
    en: 'Journal entries',
    group: 'accounting',
    code: 'JV',
    desc: 'قيود مدينة ودائنة متوازنة.',
    descEn: 'Balanced debit and credit entries.',
    fields: [
      text('number', 'رقم القيد', 'Entry no.'),
      date('date', 'التاريخ', 'Date'),
      text('desc', 'البيان', 'Description'),
      money('debit', 'مدين', 'Debit'),
      money('credit', 'دائن', 'Credit'),
      status(['معتمدة', 'مسودة']),
    ],
  },
  {
    key: 'receipts',
    path: '/receipts',
    ar: 'سندات القبض',
    en: 'Receipt vouchers',
    group: 'accounting',
    code: 'RCV',
    desc: 'سندات قبض نقدية من العملاء.',
    descEn: 'Cash received from customers.',
    fields: [
      text('number', 'رقم السند', 'Voucher no.'),
      { k: 'customer', ar: 'العميل', en: 'Customer', type: 'select', source: 'companies' },
      date('date', 'التاريخ', 'Date'),
      money('total', 'المبلغ', 'Amount'),
      { k: 'method', ar: 'طريقة الدفع', en: 'Method', type: 'select', source: 'methods' },
      status(['معتمدة', 'مسودة']),
    ],
  },
  {
    key: 'daily-restrictions',
    path: '/daily-restrictions',
    ar: 'القيود المحاسبية',
    en: 'Daily restrictions',
    group: 'accounting',
    code: 'DRS',
    desc: 'قيود يومية مرتبطة بالمستخلصات والمصروفات.',
    descEn: 'Daily entries linked to expenses and accruals.',
    fields: [
      text('number', 'الرقم', 'No.'),
      date('date', 'التاريخ', 'Date'),
      { k: 'account', ar: 'الحساب', en: 'Account', type: 'select', source: 'accountNames' },
      money('total', 'المبلغ', 'Amount'),
      status(['معتمدة', 'مسودة', 'ملغاة']),
    ],
  },
  {
    key: 'taxes',
    path: '/taxes',
    ar: 'الضرائب',
    en: 'Taxes',
    group: 'settings',
    code: 'TAX',
    desc: 'نسب الضريبة المطبقة على الفواتير.',
    descEn: 'Tax rates applied to invoices.',
    fields: [
      text('name', 'اسم الضريبة', 'Tax name'),
      { k: 'rate', ar: 'النسبة', en: 'Rate', type: 'percent' },
      { k: 'account', ar: 'حساب الضريبة', en: 'Account', type: 'select', source: 'accountNames' },
      status(['نشط', 'متوقف']),
    ],
  },

  // -------------------------------------------------------- الموارد البشرية
  {
    key: 'employee',
    path: '/employee',
    ar: 'الموظفون',
    en: 'Employees',
    group: 'hr',
    code: 'EMP',
    desc: 'بيانات الموظفين ورواتبهم الأساسية.',
    descEn: 'Employee records and base salaries.',
    fields: [
      text('name', 'اسم الموظف', 'Employee'),
      { k: 'job', ar: 'المسمى الوظيفي', en: 'Job title', type: 'text' },
      { k: 'branch', ar: 'الفرع', en: 'Branch', type: 'select', source: 'branches' },
      { k: 'phone', ar: 'رقم الجوال', en: 'Mobile', type: 'phone' },
      money('salary', 'الراتب', 'Salary'),
      status(['نشط', 'متوقف']),
    ],
  },
  {
    key: 'HR-attendance',
    path: '/HR-attendance',
    ar: 'الحضور والانصراف',
    en: 'Attendance',
    group: 'hr',
    code: 'ATT',
    desc: 'تسجيل حضور الموظفين يوميا.',
    descEn: 'Daily clock-in and clock-out records.',
    fields: [
      { k: 'employee', ar: 'الموظف', en: 'Employee', type: 'select', source: 'people' },
      date('date', 'التاريخ', 'Date'),
      text('checkin', 'الحضور', 'Check in'),
      text('checkout', 'الانصراف', 'Check out'),
      { k: 'late', ar: 'التأخير (دقيقة)', en: 'Late (min)', type: 'number' },
      status(['مكتمل', 'قيد المراجعة']),
    ],
  },
  {
    key: 'HR-leave-management',
    path: '/HR-leave-management',
    ar: 'إدارة الإجازات',
    en: 'Leave management',
    group: 'hr',
    code: 'LV',
    desc: 'طلبات الإجازات وموافقاتها.',
    descEn: 'Leave requests and their approvals.',
    fields: [
      { k: 'employee', ar: 'الموظف', en: 'Employee', type: 'select', source: 'people' },
      { k: 'type', ar: 'نوع الإجازة', en: 'Leave type', type: 'select', source: 'leaveTypes' },
      date('date', 'من', 'From'),
      date('due', 'إلى', 'To'),
      { k: 'days', ar: 'عدد الأيام', en: 'Days', type: 'number' },
      status(['معتمدة', 'قيد المراجعة', 'مرفوضة']),
    ],
  },
  {
    key: 'HR-payslip',
    path: '/HR-payslip',
    ar: 'الرواتب',
    en: 'Payroll',
    group: 'hr',
    code: 'PAY',
    desc: 'مسير رواتب شهري لكل موظف.',
    descEn: 'Monthly payslip per employee.',
    fields: [
      { k: 'employee', ar: 'الموظف', en: 'Employee', type: 'select', source: 'people' },
      text('month', 'الشهر', 'Month'),
      money('salary', 'الراتب', 'Salary'),
      money('deduction', 'الخصومات', 'Deductions'),
      money('net', 'الصافي', 'Net'),
      status(['مدفوعة', 'قيد المراجعة']),
    ],
  },
  {
    key: 'HR-holiday',
    path: '/HR-holiday',
    ar: 'العطلات',
    en: 'Holidays',
    group: 'hr',
    code: 'HOL',
    desc: 'العطلات الرسمية في التقويم.',
    descEn: 'Official holidays on the calendar.',
    fields: [
      text('name', 'اسم العطلة', 'Holiday'),
      date('date', 'من', 'From'),
      date('due', 'إلى', 'To'),
      { k: 'days', ar: 'عدد الأيام', en: 'Days', type: 'number' },
      status(['معتمدة', 'مسودة']),
    ],
  },
  {
    key: 'HR-announcement',
    path: '/HR-announcement',
    ar: 'الإعلانات',
    en: 'Announcements',
    group: 'hr',
    code: 'ANN',
    desc: 'إعلانات داخلية للموظفين.',
    descEn: 'Internal announcements for staff.',
    fields: [
      text('name', 'العنوان', 'Title'),
      date('date', 'تاريخ النشر', 'Published'),
      { k: 'branch', ar: 'الفرع', en: 'Branch', type: 'select', source: 'branches' },
      status(['نشط', 'متوقف']),
    ],
  },

  // -------------------------------------------------------------- المدفوعات
  {
    key: 'Wallet',
    path: '/Wallet',
    ar: 'المحفظة',
    en: 'Wallet',
    group: 'payments',
    code: 'WLT',
    desc: 'حركات المحفظة والإيداعات.',
    descEn: 'Wallet movements and top-ups.',
    fields: [
      text('number', 'رقم العملية', 'Transaction no.'),
      date('date', 'التاريخ', 'Date'),
      text('desc', 'البيان', 'Description'),
      money('credit', 'إيداع', 'In'),
      money('debit', 'سحب', 'Out'),
      status(['مكتمل', 'قيد المراجعة']),
    ],
  },
  {
    key: 'Payment_links',
    path: '/Payment_links',
    ar: 'روابط الدفع',
    en: 'Payment links',
    group: 'payments',
    code: 'LNK',
    desc: 'روابط دفع تُرسل للعميل.',
    descEn: 'Payment links sent to a customer.',
    fields: [
      text('name', 'الوصف', 'Description'),
      money('total', 'المبلغ', 'Amount'),
      text('link', 'الرابط', 'Link'),
      date('date', 'تاريخ الإنشاء', 'Created'),
      status(['نشط', 'مكتمل', 'متوقف']),
    ],
  },
  {
    key: 'Transaction_history',
    path: '/Transaction_history',
    ar: 'سجل العمليات',
    en: 'Transactions',
    group: 'payments',
    code: 'TRX',
    desc: 'كل عمليات الدفع الواردة.',
    descEn: 'Every incoming payment.',
    fields: [
      text('number', 'رقم العملية', 'Reference'),
      { k: 'customer', ar: 'العميل', en: 'Customer', type: 'select', source: 'companies' },
      date('date', 'التاريخ', 'Date'),
      money('total', 'المبلغ', 'Amount'),
      { k: 'method', ar: 'الوسيلة', en: 'Method', type: 'select', source: 'methods' },
      status(['مكتمل', 'قيد المراجعة', 'مرفوضة']),
    ],
  },
  {
    key: 'payouts',
    path: '/payouts',
    ar: 'التسويات',
    en: 'Payouts',
    group: 'payments',
    code: 'PYT',
    desc: 'تحويل مستحقات المنشأة إلى حسابها البنكي.',
    descEn: 'Transfers of the business balance to its bank.',
    fields: [
      text('number', 'رقم التسوية', 'Payout no.'),
      date('date', 'التاريخ', 'Date'),
      money('total', 'المبلغ', 'Amount'),
      text('bank', 'الحساب البنكي', 'Bank account'),
      status(['مكتمل', 'قيد المراجعة']),
    ],
  },
  {
    key: 'Payment-methods',
    path: '/Payment-methods',
    ar: 'طرق الدفع',
    en: 'Payment methods',
    group: 'settings',
    code: 'PM',
    desc: 'وسائل الدفع المتاحة للعملاء.',
    descEn: 'Payment methods offered to customers.',
    fields: [
      text('name', 'الاسم', 'Name'),
      { k: 'type', ar: 'النوع', en: 'Type', type: 'select', source: 'methodTypes' },
      status(['نشط', 'متوقف']),
    ],
  },

  // --------------------------------------------------------------- الإعدادات
  {
    key: 'branch',
    path: '/branch',
    ar: 'الفروع',
    en: 'Branches',
    group: 'settings',
    code: 'BR',
    desc: 'فروع المنشأة وعناوينها.',
    descEn: 'The business branches and addresses.',
    fields: [
      text('name', 'اسم الفرع', 'Branch'),
      { k: 'city', ar: 'المدينة', en: 'City', type: 'select', source: 'cities' },
      { k: 'phone', ar: 'الهاتف', en: 'Phone', type: 'phone' },
      { k: 'manager', ar: 'المدير', en: 'Manager', type: 'select', source: 'people' },
      status(['نشط', 'متوقف']),
    ],
  },
  {
    key: 'user-roles',
    path: '/user-roles',
    ar: 'الأدوار والصلاحيات',
    en: 'Roles & permissions',
    group: 'settings',
    code: 'ROL',
    desc: 'مجموعات الصلاحيات الممنوحة للمستخدمين.',
    descEn: 'Permission sets granted to users.',
    fields: [
      text('name', 'اسم الدور', 'Role'),
      { k: 'count', ar: 'عدد المستخدمين', en: 'Users', type: 'number' },
      text('desc', 'الوصف', 'Description'),
      status(['نشط', 'متوقف']),
    ],
  },
  {
    key: 'numbering',
    path: '/numbering',
    ar: 'ترقيم المستندات',
    en: 'Document numbering',
    group: 'settings',
    code: 'NUM',
    desc: 'بادئة وأرقام المستندات لكل نوع.',
    descEn: 'Prefix and counter for each document type.',
    fields: [
      text('name', 'نوع المستند', 'Document type'),
      text('code', 'البادئة', 'Prefix'),
      { k: 'count', ar: 'الرقم التالي', en: 'Next number', type: 'number' },
      status(['نشط', 'متوقف']),
    ],
  },
  {
    key: 'users-types',
    path: '/users-types',
    ar: 'أنواع المستخدمين',
    en: 'User types',
    group: 'settings',
    code: 'UTY',
    desc: 'تصنيف المستخدمين داخل المنشأة.',
    descEn: 'How users are classified inside the business.',
    fields: [
      text('name', 'النوع', 'Type'),
      text('desc', 'الوصف', 'Description'),
      { k: 'count', ar: 'عدد المستخدمين', en: 'Users', type: 'number' },
      status(['نشط', 'متوقف']),
    ],
  },
];

export function entityByPath(path) {
  return entities.find((e) => e.path === path);
}

// Every screen the built site answers, one index.html each.
export function allRoutes() {
  const routes = ['/', '/login', '/Signup', '/Dashboard', '/settings', '/reports', '/Admin'];
  for (const e of entities) {
    routes.push(e.path, `${e.path}/new`, `${e.path}/view`, `${e.path}/edit`);
  }
  return routes;
}

// ---------------------------------------------------------------- sample data
export function seedFor(entity) {
  const rows = [];
  const n = 14;
  for (let i = 0; i < n; i++) {
    const row = { id: `${entity.key}-${i + 1}`, _created: day(i) };
    for (const f of entity.fields) {
      row[f.k] = seedValue(f, i, entity);
    }
    rows.push(row);
  }
  return rows;
}

function seedValue(f, i, entity) {
  const pool = pools[f.source];
  if (pool) return pool[i % pool.length];
  switch (f.type) {
    case 'money':
      return [1250, 4800, 920, 15750, 3200, 640, 24800, 5100, 780, 12350, 2400, 8900, 4300, 16500][i % 14];
    case 'number':
      return [3, 12, 45, 7, 22, 1, 68, 15, 9, 33, 4, 56, 18, 27][i % 14];
    case 'percent':
      return 15;
    case 'date':
      return day(i, f.k === 'due' ? 1 : 0);
    case 'phone':
      return `055${1000000 + i * 137}`;
    case 'email':
      return `contact${i + 1}@example.com`;
    case 'status':
      return f.options[i % f.options.length];
    default:
      return defaultText(f, i, entity);
  }
}

function defaultText(f, i, entity) {
  if (f.k === 'number') return `${entity.code}-${1001 + i}`;
  if (f.k === 'name') {
    const own = namePools[entity.key];
    return own ? pick(own, i) : pick([...itemNames, ...companyNames, ...personNames], i);
  }
  if (f.k === 'desc') {
    const own = descPools[entity.key];
    return own
      ? pick(own, i)
      : pick(['مبيعات نقدية', 'مبيعات آجلة', 'تسوية شهرية', 'مصروف تشغيلي', 'دفعة مقدمة'], i);
  }
  if (f.k === 'code' || f.k === 'short') return `${entity.code}${String(i + 1).padStart(3, '0')}`;
  if (f.k === 'month') return ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو'][i % 6];
  if (f.k === 'checkin') return `08:${String(10 + i).padStart(2, '0')}`;
  if (f.k === 'checkout') return `17:${String(5 + i).padStart(2, '0')}`;
  if (f.k === 'type') return pick(f.options ? f.options : ['عام', 'تشغيلي', 'أساسي'], i);
  if (f.k === 'link') return `https://pay.example.com/${entity.code.toLowerCase()}/${1000 + i}`;
  if (f.k === 'bank') return `SA03 8000 0000 6080 1016 75${i}`;
  if (f.k === 'job') return pick(['محاسب', 'مدير مبيعات', 'كاشير', 'فني دعم', 'أمين مستودع'], i);
  if (f.k === 'parent') return pick(['—', 'خدمات', 'أجهزة'], i);
  if (f.k === 'manager') return pick(personNames, i);
  return pick(['—', 'بيان', 'تفاصيل', 'ملاحظة'], i);
}

const pools = {
  companies: companyNames,
  suppliers: ['شركة الإمداد الأولى', 'مؤسسة الرياض للتوريد', 'شركة التقنية الشاملة', 'مصنع الشرق', 'مؤسسة النقل السريع'],
  people: personNames,
  items: itemNames,
  categories: ['خدمات', 'أجهزة', 'مواد', 'برامج'],
  cities: cityNames,
  stores: ['المستودع الرئيسي', 'مستودع جدة', 'مستودع الدمام', 'مستودع المتجر'],
  branches: ['الفرع الرئيسي', 'فرع جدة', 'فرع الدمام'],
  accountTypes: ['أصول', 'خصوم', 'إيرادات', 'مصروفات'],
  accountNames: ['الصندوق', 'البنك الأهلي', 'العملاء', 'الموردون', 'ضريبة القيمة المضافة', 'المبيعات'],
  methods: ['مدى', 'فيزا', 'تحويل بنكي', 'نقدا', 'Apple Pay'],
  methodTypes: ['بطاقة', 'تحويل', 'نقدي', 'محفظة رقمية'],
  leaveTypes: ['سنوية', 'مرضية', 'طارئة', 'بدون راتب'],
};

// Each screen's name column draws from its own list: a branch screen shows
// branches, a warehouse screen shows warehouses. One shared pool put product
// and person names under "اسم الفرع".
const namePools = {
  branch: [
    'الفرع الرئيسي',
    'فرع جدة',
    'فرع الدمام',
    'فرع مكة المكرمة',
    'فرع المدينة المنورة',
    'فرع الخبر',
    'فرع الرياض',
    'فرع أبها',
  ],
  warehouses: [
    'المستودع الرئيسي',
    'مستودع جدة',
    'مستودع الدمام',
    'مستودع الخبر',
    'مستودع مكة المكرمة',
    'مستودع المتجر',
  ],
  'product-category': [
    'خدمات',
    'أجهزة',
    'مواد',
    'برامج',
    'قطع غيار',
    'مستلزمات مكتبية',
    'إكسسوارات',
    'خدمات صيانة',
  ],
  'measure-units': ['حبة', 'علبة', 'كرتون', 'كيلوجرام', 'لتر', 'متر', 'ساعة', 'خدمة'],
  customers: companyNames,
  suppliers: [
    'شركة الإمداد الأولى',
    'مؤسسة الرياض للتوريد',
    'شركة التقنية الشاملة',
    'مصنع الشرق',
    'مؤسسة النقل السريع',
  ],
  accounts: [
    'الصندوق',
    'البنك الأهلي',
    'العملاء',
    'الموردون',
    'ضريبة القيمة المضافة',
    'المبيعات',
    'المشتريات',
    'المصروفات',
  ],
  taxes: ['ضريبة القيمة المضافة', 'ضريبة الاستقطاع', 'ضريبة جدولية', 'ضريبة صفرية'],
  employee: personNames,
  'price-list': [
    'قائمة أسعار التجزئة',
    'قائمة أسعار الجملة',
    'قائمة العملاء المميزين',
    'قائمة أسعار التصدير',
    'قائمة الصيانة السنوية',
    'قائمة المدارس',
    'قائمة الشركات',
    'قائمة موسم رمضان',
  ],
  'pos-list': [
    'كاشير الاستقبال',
    'كاشير المعرض',
    'كاشير المستودع',
    'نقطة بيع جدة',
    'نقطة بيع الدمام',
    'نقطة بيع الكاشير الثاني',
  ],
  'HR-holiday': ['عيد الفطر', 'عيد الأضحى', 'اليوم الوطني', 'يوم التأسيس', 'رأس السنة الهجرية'],
  'HR-announcement': [
    'اجتماع شهري',
    'تحديث سياسة الإجازات',
    'موعد صرف الرواتب',
    'صيانة مجدولة للنظام',
    'برنامج تدريبي',
  ],
  'Payment-methods': ['مدى', 'فيزا', 'تحويل بنكي', 'نقدا', 'محفظة إلكترونية'],
  'user-roles': ['مدير النظام', 'محاسب', 'كاشير', 'مدير مبيعات', 'أمين مستودع', 'مسؤول مشتريات'],
  numbering: [
    'فواتير المبيعات',
    'فواتير المشتريات',
    'سندات القبض',
    'عروض الأسعار',
    'قيود اليومية',
    'مرتجعات المبيعات',
  ],
  'users-types': ['مدير النظام', 'موظف', 'محاسب', 'مشاهد', 'كاشير'],
};

// "الوصف" and "البيان" also read oddly when every screen borrows the sales words.
const descPools = {
  'user-roles': [
    'صلاحيات كاملة على النظام',
    'إدارة الفواتير والتقارير',
    'إصدار الفواتير والمدفوعات',
    'متابعة المخزون والمستودعات',
    'إدخال المشتريات فقط',
  ],
  'users-types': [
    'كل الشاشات والصلاحيات',
    'الشاشات التشغيلية فقط',
    'الشاشات المالية',
    'عرض فقط بدون تعديل',
  ],
  Wallet: ['إيداع عميل', 'دفعة مورد', 'تحويل داخلي', 'سحب مصروف', 'استرداد مبلغ'],
};

export const countries = [
  { code: '966', ar: 'السعودية', en: 'Saudi Arabia' },
  { code: '971', ar: 'الإمارات', en: 'United Arab Emirates' },
  { code: '973', ar: 'البحرين', en: 'Bahrain' },
  { code: '965', ar: 'الكويت', en: 'Kuwait' },
  { code: '974', ar: 'قطر', en: 'Qatar' },
  { code: '968', ar: 'عُمان', en: 'Oman' },
  { code: '962', ar: 'الأردن', en: 'Jordan' },
  { code: '20', ar: 'مصر', en: 'Egypt' },
  { code: '964', ar: 'العراق', en: 'Iraq' },
  { code: '212', ar: 'المغرب', en: 'Morocco' },
];
