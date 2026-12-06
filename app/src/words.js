// One language at a time.
//
// The sample records are written in Arabic, and the original product stores its
// pick-list values in Arabic too (a status is the word itself, not a code). So
// when the interface is switched to English those stored words would show up as
// Arabic text inside an English screen — exactly the mixture this file removes.
// Each known value gets an English counterpart here; anything the person typed
// themselves is shown as they typed it, because that is their own wording and
// translating it would be wrong.
import { useLang } from './i18n.jsx';

const EN = {
  // --- record statuses -----------------------------------------------------
  'مدفوعة': 'Paid',
  'غير مدفوعة': 'Unpaid',
  'مدفوعة جزئيا': 'Partly paid',
  'ملغاة': 'Cancelled',
  'نشط': 'Active',
  'متوقف': 'Inactive',
  'مسودة': 'Draft',
  'قيد المراجعة': 'In review',
  'معتمدة': 'Approved',
  'مرفوضة': 'Rejected',
  'مكتمل': 'Completed',

  // --- months --------------------------------------------------------------
  'يناير': 'January',
  'فبراير': 'February',
  'مارس': 'March',
  'أبريل': 'April',
  'مايو': 'May',
  'يونيو': 'June',

  // --- cities and places ---------------------------------------------------
  'الرياض': 'Riyadh',
  'جدة': 'Jeddah',
  'الدمام': 'Dammam',
  'مكة المكرمة': 'Makkah',
  'المدينة المنورة': 'Madinah',
  'الخبر': 'Khobar',

  // --- customer and supplier names ----------------------------------------
  'مؤسسة النخبة التجارية': 'Elite Trading Est.',
  'شركة الأفق للمقاولات': 'Ufuq Contracting Co.',
  'مصنع الرياض للبلاستيك': 'Riyadh Plastics Factory',
  'مؤسسة رواد التقنية': 'Ruwwad Tech Est.',
  'شركة البحر الأحمر للشحن': 'Red Sea Shipping Co.',
  'متجر الواحة': 'Al Wahah Store',
  'مجموعة الدرة القابضة': 'Durrah Holding Group',
  'مؤسسة البناء الحديث': 'Modern Build Est.',
  'شركة الإمداد الأولى': 'First Supply Co.',
  'مؤسسة الرياض للتوريد': 'Riyadh Supply Est.',
  'شركة التقنية الشاملة': 'Total Tech Co.',
  'مصنع الشرق': 'East Factory',
  'مؤسسة النقل السريع': 'Fast Transport Est.',

  // --- people --------------------------------------------------------------
  'عبدالله الحربي': 'Abdullah Alharbi',
  'سارة العتيبي': 'Sarah Alotaibi',
  'محمد القحطاني': 'Mohammed Alqahtani',
  'نورة الشمري': 'Noura Alshammari',
  'خالد الدوسري': 'Khalid Aldosari',
  'ريم الغامدي': 'Reem Alghamdi',
  'فهد السبيعي': 'Fahad Alsubaie',
  'هند المطيري': 'Hind Almutairi',
  'سلطان الزهراني': 'Sultan Alzahrani',
  'لمى العنزي': 'Lama Alanazi',

  // --- products and services ----------------------------------------------
  'خدمة استشارية': 'Consulting service',
  'مؤسسة تجريبية': 'Sample business',
  'جهاز عرض': 'Projector',
  'تدريب احترافي': 'Professional training',
  'مادة أولية': 'Raw material',
  'حبر طابعة': 'Printer ink',
  'دعم فني سنوي': 'Annual support',
  'رخصة برنامج': 'Software licence',
  'معدات مكتبية': 'Office equipment',
  'خدمة تركيب': 'Installation service',

  // --- categories, stores, branches ---------------------------------------
  'خدمات': 'Services',
  'أجهزة': 'Devices',
  'مواد': 'Materials',
  'برامج': 'Software',
  'المستودع الرئيسي': 'Main warehouse',
  'مستودع جدة': 'Jeddah warehouse',
  'مستودع الدمام': 'Dammam warehouse',
  'مستودع المتجر': 'Shop warehouse',
  'الفرع الرئيسي': 'Head office',
  'فرع جدة': 'Jeddah branch',
  'فرع الدمام': 'Dammam branch',

  // --- accounts and payments ----------------------------------------------
  'أصول': 'Assets',
  'خصوم': 'Liabilities',
  'إيرادات': 'Revenue',
  'مصروفات': 'Expenses',
  'الصندوق': 'Cash',
  'البنك الأهلي': 'Alahli Bank',
  'العملاء': 'Customers',
  'الموردون': 'Suppliers',
  'ضريبة القيمة المضافة': 'VAT',
  'المبيعات': 'Sales',
  'مدى': 'Mada',
  'فيزا': 'Visa',
  'تحويل بنكي': 'Bank transfer',
  'نقدا': 'Cash',
  'بطاقة': 'Card',
  'تحويل': 'Transfer',
  'نقدي': 'Cash',
  'محفظة رقمية': 'Digital wallet',
  'إيداع': 'Deposit',
  'سحب': 'Withdrawal',
  'مدين': 'Debit',
  'دائن': 'Credit',

  // --- leave types ---------------------------------------------------------
  'سنوية': 'Annual',
  'مرضية': 'Sick',
  'طارئة': 'Emergency',
  'بدون راتب': 'Unpaid',

  // --- job titles ----------------------------------------------------------
  'محاسب': 'Accountant',
  'مدير مبيعات': 'Sales manager',
  'كاشير': 'Cashier',
  'فني دعم': 'Support technician',
  'أمين مستودع': 'Storekeeper',

  // --- short descriptions and generic values ------------------------------
  'مبيعات نقدية': 'Cash sales',
  'مبيعات آجلة': 'Credit sales',
  'تسوية شهرية': 'Monthly settlement',
  'مصروف تشغيلي': 'Operating expense',
  'دفعة مقدمة': 'Advance payment',
  'عام': 'General',
  'تشغيلي': 'Operating',
  'أساسي': 'Primary',
  'بيان': 'Statement',
  'تفاصيل': 'Details',
  'ملاحظة': 'Note',

  // --- branch, warehouse and unit names ------------------------------------
  'فرع مكة المكرمة': 'Makkah branch',
  'فرع المدينة المنورة': 'Madinah branch',
  'فرع الخبر': 'Khobar branch',
  'فرع الرياض': 'Riyadh branch',
  'فرع أبها': 'Abha branch',
  'مستودع الخبر': 'Khobar warehouse',
  'مستودع مكة المكرمة': 'Makkah warehouse',
  'قطع غيار': 'Spare parts',
  'مستلزمات مكتبية': 'Office supplies',
  'إكسسوارات': 'Accessories',
  'خدمات صيانة': 'Maintenance services',
  'حبة': 'Piece',
  'علبة': 'Box',
  'كرتون': 'Carton',
  'كيلوجرام': 'Kilogram',
  'لتر': 'Litre',
  'متر': 'Metre',
  'ساعة': 'Hour',
  'خدمة': 'Service',

  // --- account and tax names ------------------------------------------------
  'المشتريات': 'Purchases',
  'المصروفات': 'Expenses',
  'ضريبة الاستقطاع': 'Withholding tax',
  'ضريبة جدولية': 'Scheduled tax',
  'ضريبة صفرية': 'Zero-rated tax',

  // --- price lists and tills -----------------------------------------------
  'قائمة أسعار التجزئة': 'Retail price list',
  'قائمة أسعار الجملة': 'Wholesale price list',
  'قائمة العملاء المميزين': 'VIP customer list',
  'قائمة أسعار التصدير': 'Export price list',
  'قائمة الصيانة السنوية': 'Annual service list',
  'قائمة المدارس': 'Schools list',
  'قائمة الشركات': 'Companies list',
  'قائمة موسم رمضان': 'Ramadan season list',
  'كاشير الاستقبال': 'Reception till',
  'كاشير المعرض': 'Showroom till',
  'كاشير المستودع': 'Warehouse till',
  'نقطة بيع جدة': 'Jeddah point of sale',
  'نقطة بيع الدمام': 'Dammam point of sale',
  'نقطة بيع الكاشير الثاني': 'Second till',

  // --- HR names -------------------------------------------------------------
  'عيد الفطر': 'Eid al-Fitr',
  'عيد الأضحى': 'Eid al-Adha',
  'اليوم الوطني': 'National Day',
  'يوم التأسيس': 'Founding Day',
  'رأس السنة الهجرية': 'Hijri new year',
  'اجتماع شهري': 'Monthly meeting',
  'تحديث سياسة الإجازات': 'Leave policy update',
  'موعد صرف الرواتب': 'Payroll date',
  'صيانة مجدولة للنظام': 'Scheduled maintenance',
  'برنامج تدريبي': 'Training programme',

  // --- payment methods, roles, numbering ------------------------------------
  'محفظة إلكترونية': 'E-wallet',
  'مدير النظام': 'System admin',
  'مسؤول مشتريات': 'Purchasing officer',
  'موظف': 'Employee',
  'مشاهد': 'Viewer',
  'فواتير المبيعات': 'Sales invoices',
  'فواتير المشتريات': 'Purchase invoices',
  'سندات القبض': 'Receipt vouchers',
  'عروض الأسعار': 'Quotations',
  'قيود اليومية': 'Journal entries',
  'مرتجعات المبيعات': 'Sales returns',

  // --- role and wallet descriptions ----------------------------------------
  'صلاحيات كاملة على النظام': 'Full system access',
  'إدارة الفواتير والتقارير': 'Invoices and reports',
  'إصدار الفواتير والمدفوعات': 'Issue invoices and payments',
  'متابعة المخزون والمستودعات': 'Stock and warehouses',
  'إدخال المشتريات فقط': 'Purchases only',
  'كل الشاشات والصلاحيات': 'Every screen and permission',
  'الشاشات التشغيلية فقط': 'Operations screens only',
  'الشاشات المالية': 'Finance screens',
  'عرض فقط بدون تعديل': 'Read only',
  'إيداع عميل': 'Customer deposit',
  'دفعة مورد': 'Supplier payment',
  'تحويل داخلي': 'Internal transfer',
  'سحب مصروف': 'Expense withdrawal',
  'استرداد مبلغ': 'Refund',
};

// Text shown as it was stored, or its English counterpart when the interface is
// in English. Numbers, dates, codes and anything unknown come back untouched.
export function words(value, isAr) {
  if (isAr || value === null || value === undefined) return value;
  const key = String(value);
  return Object.prototype.hasOwnProperty.call(EN, key) ? EN[key] : value;
}

// The same thing as a hook, for use inside a component.
export function useWords() {
  const { isAr } = useLang();
  return (value) => words(value, isAr);
}
