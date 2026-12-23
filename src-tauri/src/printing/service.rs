//! Orchestration: validate, then drive a device through one document per copy.
//!
//! The platform lives behind two small traits, so the parts that are easy to get
//! wrong - refusing an unknown printer, bounding the copy count, aborting a
//! half-written document, and closing the handle on EVERY exit path - are
//! ordinary Rust that runs in CI on any machine, with no printer and no paper.
//! `windows_spooler.rs` is then only the Win32 calls themselves.

use super::kitchen::{build_kitchen_page, validate_kitchen_ticket, KitchenTicketDoc};
use super::page::{build_test_page, PageLine};
use super::receipt::{build_receipt_page, validate_receipt, ReceiptDoc};
use super::report::{build_report_page, validate_report, ReportDoc};
use super::types::{
    resolve_printer, validate_copies, InstalledPrinter, PaperWidth, PrintError, PrintOutcome,
    TestPageContext,
};

/// Enumerating printers.
pub trait PrinterCatalogue {
    fn list(&self) -> Result<Vec<InstalledPrinter>, PrintError>;
}

/// One printing device, driven one document at a time.
///
/// Split into steps rather than a single `print()` so the failure and cleanup
/// paths are reachable from a test. Each step maps to a Win32 call; the ordering
/// is the contract the spooler requires.
pub trait PrintDevice {
    fn open(&mut self, printer: &str) -> Result<(), PrintError>;
    fn start_document(&mut self, title: &str) -> Result<u32, PrintError>;
    fn draw(&mut self, paper: PaperWidth, lines: &[PageLine]) -> Result<(), PrintError>;
    fn finish_document(&mut self) -> Result<(), PrintError>;
    /// Cancel a document that was started but cannot be completed. Best-effort:
    /// there is nothing useful to do if cancelling itself fails.
    fn abort_document(&mut self);
    /// Release the handle. Must be safe to call once per successful `open`.
    fn close(&mut self);
}

/// What each document calls itself IN THE WINDOWS QUEUE.
///
/// Not cosmetic. This string is what an operator sees in the printer queue and
/// in a driver's job history, and it is the only label they have when deciding
/// which stuck job to cancel. Every document used to be titled "Breadee printer
/// test", so a real customer receipt appeared in the spooler as a test page -
/// which is exactly the job someone would cancel without hesitation.
///
/// The titles stay deliberately free of order numbers, customer names and
/// amounts: queue titles are visible to anyone who can see the printer, and are
/// retained by the spooler after the job is gone.
pub const TEST_DOCUMENT_TITLE: &str = "Breadee printer test";
pub const RECEIPT_DOCUMENT_TITLE: &str = "Breadee customer receipt";
pub const KITCHEN_DOCUMENT_TITLE: &str = "Breadee kitchen ticket";
pub const REPORT_DOCUMENT_TITLE: &str = "Breadee shift report";

/// Print exactly one document.
///
/// Once `start_document` has succeeded the spooler holds a partially written
/// document, so every later failure aborts it before closing. Leaving it open
/// would strand a job in the queue that an operator has to find and cancel by
/// hand - and on a thermal roll a stranded document can hold the cutter.
pub fn print_one_copy<D: PrintDevice>(
    device: &mut D,
    printer: &str,
    paper: PaperWidth,
    lines: &[PageLine],
    title: &str,
) -> Result<u32, PrintError> {
    // Nothing is open yet, so a failure here needs no cleanup.
    device.open(printer)?;

    let job_id = match device.start_document(title) {
        Ok(id) => id,
        Err(e) => {
            device.close();
            return Err(e);
        }
    };

    if let Err(e) = device.draw(paper, lines) {
        device.abort_document();
        device.close();
        return Err(e);
    }

    if let Err(e) = device.finish_document() {
        device.abort_document();
        device.close();
        return Err(e);
    }

    device.close();
    Ok(job_id)
}

/// The printers Windows offers this user session.
pub fn list_printers<C: PrinterCatalogue>(catalogue: &C) -> Result<Vec<InstalledPrinter>, PrintError> {
    catalogue.list()
}

/// Validate a test-print request and run it.
///
/// The copies rule now lives on `print_document`, which is the one path both
/// this and the cashier receipt take.
#[allow(clippy::too_many_arguments)]
pub fn print_test_page<C, D, F>(
    catalogue: &C,
    make_device: F,
    printer_name: &str,
    paper: PaperWidth,
    copies_requested: u32,
    now: &str,
    context: Option<&TestPageContext>,
) -> Result<PrintOutcome, PrintError>
where
    C: PrinterCatalogue,
    D: PrintDevice,
    F: Fn() -> D,
{
    // The page is built from the RESOLVED name, so the paper says which printer
    // Windows actually matched rather than what the caller typed.
    print_document(
        catalogue,
        make_device,
        printer_name,
        paper,
        copies_requested,
        TEST_DOCUMENT_TITLE,
        |resolved| {
            // `context` is P2's addition - the Breadee alias and role the
            // diagnostic page prints as its caption. It is forwarded rather than
            // dropped: a test page that no longer says which configured printer
            // it came from is the one thing that page exists to prove.
            Ok(build_test_page(resolved, paper, now, context))
        },
    )
}

/// Print a document, once per copy.
///
/// The single audited path to paper: validate the copy count, re-enumerate and
/// resolve the printer, build the lines, then drive the device. Both the
/// diagnostic page and the cashier receipt go through here, so there is one
/// place where "may this be printed, and to what?" is decided - and adding a
/// third document later cannot quietly acquire different rules.
///
/// COPIES ARE SEPARATE DOCUMENTS. Driver-level copy counts are honoured
/// inconsistently across thermal drivers - some ignore the field, some apply it
/// per page rather than per document - so N copies is N spool jobs. It is
/// slower and it is predictable, and for something a human is standing over,
/// predictable wins.
#[allow(clippy::too_many_arguments)]
pub fn print_document<C, D, F, B>(
    catalogue: &C,
    make_device: F,
    printer_name: &str,
    paper: PaperWidth,
    copies_requested: u32,
    title: &str,
    build: B,
) -> Result<PrintOutcome, PrintError>
where
    C: PrinterCatalogue,
    D: PrintDevice,
    F: Fn() -> D,
    B: Fn(&str) -> Result<Vec<PageLine>, PrintError>,
{
    let copies = validate_copies(copies_requested)?;

    // Re-enumerate rather than trusting the name the frontend sent. The list the
    // operator chose from may be minutes old, and a printer can be removed.
    let installed = catalogue.list()?;
    let target = resolve_printer(printer_name, &installed)?;
    let name = target.name.clone();

    // Built AFTER validation, so a rejected document never opens a device.
    let lines = build(&name)?;

    let mut job_ids = Vec::new();
    let mut first_error = None;
    for _ in 0..copies {
        let mut device = make_device();
        match print_one_copy(&mut device, &name, paper, &lines, title) {
            Ok(id) => job_ids.push(id),
            Err(e) => {
                first_error = Some(e);
                // Stop at the first failure: if the device is refusing, further
                // copies would queue more failures, not more paper.
                break;
            }
        }
    }

    let copies_accepted = job_ids.len() as u8;

    // Nothing at all was taken: report the failure rather than an empty success.
    if copies_accepted == 0 {
        return Err(first_error.unwrap_or(PrintError::WriteFailed {
            printer: name,
            detail: "no copies were requested".into(),
        }));
    }

    let warning = first_error.map(|e| {
        format!(
            "Only {copies_accepted} of {copies} copies were accepted ({}).",
            e.code()
        )
    });

    Ok(PrintOutcome {
        accepted: true,
        printer_name: name,
        copies_requested: copies,
        copies_accepted,
        job_ids,
        warning,
    })
}

/// Print a cashier receipt (Level 3E-B).
///
/// Manual only. Nothing in this crate calls it on payment, on order submission
/// or on a timer - it runs because an operator pressed Print and then confirmed
/// a named printer. That is deliberate: paper is a physical event, and coupling
/// it to a financial transaction is how a spooler problem turns into a refund
/// argument. A failure here cannot reach the order, because the order is not in
/// scope of this function at all.
pub fn print_receipt<C, D, F>(
    catalogue: &C,
    make_device: F,
    printer_name: &str,
    paper: PaperWidth,
    copies_requested: u32,
    doc: &ReceiptDoc,
) -> Result<PrintOutcome, PrintError>
where
    C: PrinterCatalogue,
    D: PrintDevice,
    F: Fn() -> D,
{
    validate_receipt(doc)?;
    print_document(
        catalogue,
        make_device,
        printer_name,
        paper,
        copies_requested,
        RECEIPT_DOCUMENT_TITLE,
        |_| Ok(build_receipt_page(doc, paper)),
    )
}

/// Print a kitchen ticket.
///
/// Takes the SAME path as the other two documents - one validation, one printer
/// resolution, one device driver, one cleanup rule. The only thing that differs
/// is which lines get built, which is the whole point of `print_document`.
///
/// It reads no order, no payment and no shift, exactly like `print_receipt`: the
/// caller has already committed the transaction and hands over a finished
/// document. A ticket that fails to print therefore cannot reach the order it
/// describes, because the order is not in scope of this function at all.
pub fn print_kitchen_ticket<C, D, F>(
    catalogue: &C,
    make_device: F,
    printer_name: &str,
    paper: PaperWidth,
    copies_requested: u32,
    doc: &KitchenTicketDoc,
) -> Result<PrintOutcome, PrintError>
where
    C: PrinterCatalogue,
    D: PrintDevice,
    F: Fn() -> D,
{
    validate_kitchen_ticket(doc)?;
    print_document(
        catalogue,
        make_device,
        printer_name,
        paper,
        copies_requested,
        KITCHEN_DOCUMENT_TITLE,
        |_| Ok(build_kitchen_page(doc, paper)),
    )
}

/// Print an end-of-shift report.
///
/// Same path as the other three documents. It reads no shift and no order: the
/// caller composes the lines from snapshots it has already displayed, so the
/// paper and the screen cannot disagree. A failure here cannot reach the shift,
/// because the shift is not in scope of this function at all - a report that
/// fails to print is a report, not a broken close.
pub fn print_report<C, D, F>(
    catalogue: &C,
    make_device: F,
    printer_name: &str,
    paper: PaperWidth,
    copies_requested: u32,
    doc: &ReportDoc,
) -> Result<PrintOutcome, PrintError>
where
    C: PrinterCatalogue,
    D: PrintDevice,
    F: Fn() -> D,
{
    validate_report(doc)?;
    print_document(
        catalogue,
        make_device,
        printer_name,
        paper,
        copies_requested,
        REPORT_DOCUMENT_TITLE,
        |_| Ok(build_report_page(doc, paper)),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::page::{ARABIC_SAMPLE, MIXED_SAMPLE};
    use super::super::receipt::{ReceiptLine, ReceiptModifier};
    use super::super::types::PrinterStatus;
    use std::cell::RefCell;
    use std::rc::Rc;

    #[derive(Debug, Clone, PartialEq, Eq)]
    enum Step {
        Open(String),
        StartDoc(String),
        Draw(usize),
        FinishDoc,
        AbortDoc,
        Close,
    }

    /// Where a scripted device should fail.
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum FailAt {
        Never,
        Open,
        StartDoc,
        Draw,
        FinishDoc,
    }

    struct MockDevice {
        fail_at: FailAt,
        steps: Rc<RefCell<Vec<Step>>>,
        next_job: u32,
    }

    impl PrintDevice for MockDevice {
        fn open(&mut self, printer: &str) -> Result<(), PrintError> {
            self.steps.borrow_mut().push(Step::Open(printer.to_string()));
            if self.fail_at == FailAt::Open {
                return Err(PrintError::OpenPrinterFailed {
                    printer: printer.into(),
                    detail: "mock".into(),
                });
            }
            Ok(())
        }
        fn start_document(&mut self, title: &str) -> Result<u32, PrintError> {
            self.steps.borrow_mut().push(Step::StartDoc(title.to_string()));
            if self.fail_at == FailAt::StartDoc {
                return Err(PrintError::StartDocumentFailed {
                    printer: "mock".into(),
                    detail: "mock".into(),
                });
            }
            Ok(self.next_job)
        }
        fn draw(&mut self, _paper: PaperWidth, lines: &[PageLine]) -> Result<(), PrintError> {
            self.steps.borrow_mut().push(Step::Draw(lines.len()));
            if self.fail_at == FailAt::Draw {
                return Err(PrintError::WriteFailed { printer: "mock".into(), detail: "mock".into() });
            }
            Ok(())
        }
        fn finish_document(&mut self) -> Result<(), PrintError> {
            self.steps.borrow_mut().push(Step::FinishDoc);
            if self.fail_at == FailAt::FinishDoc {
                return Err(PrintError::FinishDocumentFailed {
                    printer: "mock".into(),
                    detail: "mock".into(),
                });
            }
            Ok(())
        }
        fn abort_document(&mut self) {
            self.steps.borrow_mut().push(Step::AbortDoc);
        }
        fn close(&mut self) {
            self.steps.borrow_mut().push(Step::Close);
        }
    }

    struct MockCatalogue {
        printers: Vec<InstalledPrinter>,
        fail: bool,
    }

    impl PrinterCatalogue for MockCatalogue {
        fn list(&self) -> Result<Vec<InstalledPrinter>, PrintError> {
            if self.fail {
                return Err(PrintError::PrinterEnumerationFailed { detail: "mock".into() });
            }
            Ok(self.printers.clone())
        }
    }

    fn catalogue(names: &[&str]) -> MockCatalogue {
        MockCatalogue {
            printers: names
                .iter()
                .enumerate()
                .map(|(i, n)| InstalledPrinter {
                    name: n.to_string(),
                    is_default: i == 0,
                    status: PrinterStatus::Unknown,
                })
                .collect(),
            fail: false,
        }
    }

    fn run(
        cat: &MockCatalogue,
        fail_at: FailAt,
        printer: &str,
        copies: u32,
    ) -> (Result<PrintOutcome, PrintError>, Vec<Step>) {
        let steps = Rc::new(RefCell::new(Vec::new()));
        let s = Rc::clone(&steps);
        let result = print_test_page(
            cat,
            || MockDevice { fail_at, steps: Rc::clone(&s), next_job: 7 },
            printer,
            PaperWidth::Mm80,
            copies,
            "2026-08-11 10:00",
            None,
        );
        let recorded = steps.borrow().clone();
        (result, recorded)
    }

    #[test]
    fn a_successful_copy_runs_the_spooler_sequence_in_order() {
        let (result, steps) = run(&catalogue(&["Star TSP100"]), FailAt::Never, "Star TSP100", 1);
        let outcome = result.unwrap();
        assert!(outcome.accepted);
        assert_eq!(outcome.copies_accepted, 1);
        assert_eq!(outcome.job_ids, vec![7]);
        assert!(outcome.warning.is_none());
        assert!(matches!(steps[0], Step::Open(_)));
        assert!(matches!(steps[1], Step::StartDoc(_)));
        assert!(matches!(steps[2], Step::Draw(_)));
        assert_eq!(steps[3], Step::FinishDoc);
        assert_eq!(steps[4], Step::Close);
        // Nothing was aborted on the happy path.
        assert!(!steps.contains(&Step::AbortDoc));
    }

    #[test]
    fn the_document_carries_the_diagnostic_page_including_arabic() {
        let steps = Rc::new(RefCell::new(Vec::new()));
        let s = Rc::clone(&steps);
        let mut device = MockDevice { fail_at: FailAt::Never, steps: s, next_job: 1 };
        let lines = build_test_page("P", PaperWidth::Mm80, "t", None);
        print_one_copy(&mut device, "P", PaperWidth::Mm80, &lines, TEST_DOCUMENT_TITLE).unwrap();
        assert!(lines.iter().any(|l| l.text == ARABIC_SAMPLE));
        assert!(lines.iter().any(|l| l.text == MIXED_SAMPLE));
        assert!(steps.borrow().contains(&Step::Draw(lines.len())));
    }

    #[test]
    fn a_failure_to_open_leaves_nothing_to_clean_up() {
        let (result, steps) = run(&catalogue(&["P"]), FailAt::Open, "P", 1);
        assert!(matches!(result, Err(PrintError::OpenPrinterFailed { .. })));
        // No document was started, so no abort and no close are owed.
        assert_eq!(steps, vec![Step::Open("P".into())]);
    }

    #[test]
    fn a_failure_to_start_the_document_still_closes_the_handle() {
        let (result, steps) = run(&catalogue(&["P"]), FailAt::StartDoc, "P", 1);
        assert!(matches!(result, Err(PrintError::StartDocumentFailed { .. })));
        assert_eq!(*steps.last().unwrap(), Step::Close);
        // Nothing was started, so there is nothing to abort.
        assert!(!steps.contains(&Step::AbortDoc));
    }

    #[test]
    fn a_write_failure_aborts_the_document_and_then_closes() {
        let (result, steps) = run(&catalogue(&["P"]), FailAt::Draw, "P", 1);
        assert!(matches!(result, Err(PrintError::WriteFailed { .. })));
        let abort = steps.iter().position(|s| *s == Step::AbortDoc).expect("must abort");
        let close = steps.iter().position(|s| *s == Step::Close).expect("must close");
        assert!(abort < close, "the document must be aborted before the handle closes");
    }

    #[test]
    fn a_finish_failure_aborts_the_document_and_then_closes() {
        let (result, steps) = run(&catalogue(&["P"]), FailAt::FinishDoc, "P", 1);
        assert!(matches!(result, Err(PrintError::FinishDocumentFailed { .. })));
        assert!(steps.contains(&Step::AbortDoc));
        assert_eq!(*steps.last().unwrap(), Step::Close);
    }

    #[test]
    fn the_handle_is_closed_on_every_exit_path() {
        for fail_at in [FailAt::Never, FailAt::StartDoc, FailAt::Draw, FailAt::FinishDoc] {
            let (_, steps) = run(&catalogue(&["P"]), fail_at, "P", 1);
            assert_eq!(*steps.last().unwrap(), Step::Close, "close is owed after a successful open");
        }
    }

    #[test]
    fn each_copy_is_its_own_document() {
        let (result, steps) = run(&catalogue(&["P"]), FailAt::Never, "P", 3);
        assert_eq!(result.unwrap().copies_accepted, 3);
        assert_eq!(steps.iter().filter(|s| matches!(s, Step::StartDoc(_))).count(), 3);
        assert_eq!(steps.iter().filter(|s| **s == Step::FinishDoc).count(), 3);
        assert_eq!(steps.iter().filter(|s| **s == Step::Close).count(), 3);
    }

    #[test]
    fn an_unknown_printer_is_refused_before_any_device_is_touched() {
        let (result, steps) = run(&catalogue(&["Star TSP100"]), FailAt::Never, "Ghost", 1);
        assert!(matches!(result, Err(PrintError::PrinterNotFound { .. })));
        assert!(steps.is_empty(), "nothing may be opened for an unknown printer");
    }

    #[test]
    fn an_invalid_copy_count_is_refused_before_enumeration() {
        for bad in [0, 6, 99] {
            let (result, steps) = run(&catalogue(&["P"]), FailAt::Never, "P", bad);
            assert!(matches!(result, Err(PrintError::InvalidCopyCount { .. })), "copies={bad}");
            assert!(steps.is_empty());
        }
    }

    #[test]
    fn every_supported_width_reaches_the_device() {
        for paper in [PaperWidth::Mm58, PaperWidth::Mm80, PaperWidth::CustomMm(72)] {
            let steps = Rc::new(RefCell::new(Vec::new()));
            let s = Rc::clone(&steps);
            let cat = catalogue(&["P"]);
            let out = print_test_page(
                &cat,
                || MockDevice { fail_at: FailAt::Never, steps: Rc::clone(&s), next_job: 1 },
                "P",
                paper,
                1,
                "t",
                None,
            );
            assert!(out.unwrap().accepted, "{} must print", paper.label());
        }
    }

    #[test]
    fn enumeration_failure_is_reported_and_prints_nothing() {
        let cat = MockCatalogue { printers: vec![], fail: true };
        let (result, steps) = run(&cat, FailAt::Never, "P", 1);
        assert!(matches!(result, Err(PrintError::PrinterEnumerationFailed { .. })));
        assert!(steps.is_empty());
    }

    // --- receipts (Level 3E-B) ----------------------------------------------

    fn receipt() -> ReceiptDoc {
        ReceiptDoc {
            business_name: "Dominos Pizza".into(),
            branch_name: "Main Branch".into(),
            staff_name: Some("Cashier".into()),
            order_number: "260809-0001".into(),
            order_type: "Delivery".into(),
            at: "8/9/2026, 8:12:54 PM".into(),
            paid: true,
            method: Some("cash".into()),
            currency: "USD".into(),
            lines: vec![ReceiptLine {
                name: "Margherita".into(),
                qty: 1.0,
                line_total: 7.0,
                modifiers: vec![ReceiptModifier { name: "Small".into(), price_delta: 0.0, quantity: 1.0 }],
                note: Some("No olives".into()),
            }],
            subtotal: 7.0,
            discount: 0.0,
            delivery_fee: None,
            total: 7.0,
            total_usd: None,
            payment_status: None,
            paid_amount: None,
            balance_due: None,
            tender_currency: None,
            tender_total: None,
            tendered: None,
            change: None,
            shift_ref: None,
            table_name: None,
            seats: None,
            customer_name: Some("Desktop Level 3A QA".into()),
            customer_phone: Some("03 111 999".into()),
            delivery_address: Some("QA, Hamra, QA Street 2".into()),
            address: None,
            phone: None,
            welcome: None,
            footer: None,
            sections: None,
            qr: None,
        }
    }

    fn run_receipt(
        cat: &MockCatalogue,
        fail_at: FailAt,
        printer: &str,
        copies: u32,
        doc: &ReceiptDoc,
        paper: PaperWidth,
    ) -> (Result<PrintOutcome, PrintError>, Vec<Step>) {
        let steps = Rc::new(RefCell::new(Vec::new()));
        let s = Rc::clone(&steps);
        let result = print_receipt(
            cat,
            || MockDevice { fail_at, steps: Rc::clone(&s), next_job: 21 },
            printer,
            paper,
            copies,
            doc,
        );
        let recorded = steps.borrow().clone();
        (result, recorded)
    }

    #[test]
    fn a_receipt_prints_through_the_same_spooler_sequence() {
        let (result, steps) = run_receipt(&catalogue(&["Xprinter XP-80"]), FailAt::Never, "Xprinter XP-80", 1, &receipt(), PaperWidth::Mm80);
        let outcome = result.unwrap();
        assert!(outcome.accepted);
        assert_eq!(outcome.copies_accepted, 1);
        assert_eq!(outcome.job_ids, vec![21]);
        assert!(matches!(steps[0], Step::Open(_)));
        assert!(matches!(steps[1], Step::StartDoc(_)));
        assert!(matches!(steps[2], Step::Draw(_)));
        assert_eq!(steps[3], Step::FinishDoc);
        assert_eq!(steps[4], Step::Close);
    }

    #[test]
    fn both_widths_print_a_receipt() {
        for paper in [PaperWidth::Mm58, PaperWidth::Mm80] {
            let (result, _) = run_receipt(&catalogue(&["P"]), FailAt::Never, "P", 1, &receipt(), paper);
            assert!(result.unwrap().accepted, "{} must print", paper.label());
        }
    }

    #[test]
    fn an_invalid_receipt_never_opens_a_device() {
        let mut empty = receipt();
        empty.lines.clear();
        let (result, steps) = run_receipt(&catalogue(&["P"]), FailAt::Never, "P", 1, &empty, PaperWidth::Mm80);
        assert!(matches!(result, Err(PrintError::InvalidReceipt { .. })));
        assert!(steps.is_empty(), "a refused receipt must not reach the printer");
    }

    #[test]
    fn an_unknown_printer_refuses_a_receipt_before_any_device_is_touched() {
        let (result, steps) = run_receipt(&catalogue(&["Xprinter XP-80"]), FailAt::Never, "Ghost", 1, &receipt(), PaperWidth::Mm80);
        assert!(matches!(result, Err(PrintError::PrinterNotFound { .. })));
        assert!(steps.is_empty());
    }

    #[test]
    fn receipt_copies_are_bounded_and_each_is_its_own_document() {
        for bad in [0, 6] {
            let (result, steps) = run_receipt(&catalogue(&["P"]), FailAt::Never, "P", bad, &receipt(), PaperWidth::Mm80);
            assert!(matches!(result, Err(PrintError::InvalidCopyCount { .. })));
            assert!(steps.is_empty());
        }
        let (result, steps) = run_receipt(&catalogue(&["P"]), FailAt::Never, "P", 2, &receipt(), PaperWidth::Mm80);
        assert_eq!(result.unwrap().copies_accepted, 2);
        assert_eq!(steps.iter().filter(|s| matches!(s, Step::StartDoc(_))).count(), 2);
    }

    #[test]
    fn a_receipt_failure_still_aborts_and_closes() {
        for fail_at in [FailAt::StartDoc, FailAt::Draw, FailAt::FinishDoc] {
            let (result, steps) = run_receipt(&catalogue(&["P"]), fail_at, "P", 1, &receipt(), PaperWidth::Mm80);
            assert!(result.is_err());
            assert_eq!(*steps.last().unwrap(), Step::Close);
        }
    }

    #[test]
    fn a_receipt_is_never_retried_automatically() {
        // One attempt per copy, and a failure stops the run. Duplicate paper is
        // the failure mode this protects against.
        let (result, steps) = run_receipt(&catalogue(&["P"]), FailAt::Draw, "P", 3, &receipt(), PaperWidth::Mm80);
        assert!(result.is_err());
        assert_eq!(steps.iter().filter(|s| matches!(s, Step::StartDoc(_))).count(), 1);
    }

    #[test]
    fn the_printer_name_used_is_the_enumerated_one_not_the_requested_string() {
        // They are equal today because matching is exact. Asserting it pins the
        // property: what is opened is what Windows listed.
        let (result, steps) = run(&catalogue(&["Star TSP100"]), FailAt::Never, "Star TSP100", 1);
        assert_eq!(result.unwrap().printer_name, "Star TSP100");
        assert_eq!(steps[0], Step::Open("Star TSP100".into()));
    }

    // --- kitchen tickets ----------------------------------------------------

    fn ticket() -> KitchenTicketDoc {
        KitchenTicketDoc {
            business_name: "Dominos Pizza".into(),
            branch_name: "Main Branch".into(),
            staff_name: Some("Cashier".into()),
            order_number: "260814-0001".into(),
            order_type: "Dine-In".into(),
            at: "8/14/2026, 11:20:00 AM".into(),
            table_name: Some("Table 4".into()),
            batch_label: Some("Round 2".into()),
            customer_name: None,
            order_note: None,
            lines: vec![super::super::kitchen::KitchenLine {
                name: "Margherita".into(),
                qty: 1.0,
                modifiers: vec![super::super::kitchen::KitchenModifier { name: "Small".into(), quantity: 1.0 }],
                note: Some("No olives".into()),
            }],
            test: false,
            footer: None,
            sections: None,
        }
    }

    fn run_ticket(
        cat: &MockCatalogue,
        fail_at: FailAt,
        printer: &str,
        copies: u32,
        doc: &KitchenTicketDoc,
        paper: PaperWidth,
    ) -> (Result<PrintOutcome, PrintError>, Vec<Step>) {
        let steps = Rc::new(RefCell::new(Vec::new()));
        let s = Rc::clone(&steps);
        let result = print_kitchen_ticket(
            cat,
            || MockDevice { fail_at, steps: Rc::clone(&s), next_job: 31 },
            printer,
            paper,
            copies,
            doc,
        );
        let recorded = steps.borrow().clone();
        (result, recorded)
    }

    #[test]
    fn a_kitchen_ticket_prints_through_the_same_spooler_sequence() {
        let (result, steps) =
            run_ticket(&catalogue(&["Xprinter XP-80"]), FailAt::Never, "Xprinter XP-80", 1, &ticket(), PaperWidth::Mm80);
        let outcome = result.unwrap();
        assert!(outcome.accepted);
        assert_eq!(outcome.copies_accepted, 1);
        assert_eq!(outcome.job_ids, vec![31]);
        assert!(matches!(steps[0], Step::Open(_)));
        assert!(matches!(steps[1], Step::StartDoc(_)));
        assert!(matches!(steps[2], Step::Draw(_)));
        assert_eq!(steps[3], Step::FinishDoc);
        assert_eq!(steps[4], Step::Close);
    }

    #[test]
    fn an_invalid_kitchen_ticket_never_opens_a_device() {
        let mut empty = ticket();
        empty.lines.clear();
        let (result, steps) = run_ticket(&catalogue(&["P"]), FailAt::Never, "P", 1, &empty, PaperWidth::Mm80);
        assert!(matches!(result, Err(PrintError::InvalidReceipt { .. })));
        assert!(steps.is_empty(), "a refused ticket must not reach the printer");
    }

    #[test]
    fn an_unknown_printer_refuses_a_kitchen_ticket_before_any_device_is_touched() {
        let (result, steps) = run_ticket(&catalogue(&["P"]), FailAt::Never, "Ghost", 1, &ticket(), PaperWidth::Mm80);
        assert!(matches!(result, Err(PrintError::PrinterNotFound { .. })));
        assert!(steps.is_empty());
    }

    #[test]
    fn a_kitchen_ticket_is_never_retried_automatically() {
        let (result, steps) = run_ticket(&catalogue(&["P"]), FailAt::Draw, "P", 3, &ticket(), PaperWidth::Mm80);
        assert!(result.is_err());
        assert_eq!(steps.iter().filter(|s| matches!(s, Step::StartDoc(_))).count(), 1);
        assert_eq!(*steps.last().unwrap(), Step::Close);
    }

    #[test]
    fn every_document_names_itself_in_the_windows_queue() {
        // The three titles must be distinct and must not be each other's. A real
        // receipt titled "Breadee printer test" is a job an operator would
        // cancel without a second thought.
        let title_of = |steps: &[Step]| {
            steps
                .iter()
                .find_map(|s| match s {
                    Step::StartDoc(t) => Some(t.clone()),
                    _ => None,
                })
                .expect("a document was started")
        };

        let (_, steps) = run(&catalogue(&["P"]), FailAt::Never, "P", 1);
        assert_eq!(title_of(&steps), TEST_DOCUMENT_TITLE);

        let (_, steps) = run_receipt(&catalogue(&["P"]), FailAt::Never, "P", 1, &receipt(), PaperWidth::Mm80);
        assert_eq!(title_of(&steps), RECEIPT_DOCUMENT_TITLE);

        let (_, steps) = run_ticket(&catalogue(&["P"]), FailAt::Never, "P", 1, &ticket(), PaperWidth::Mm80);
        assert_eq!(title_of(&steps), KITCHEN_DOCUMENT_TITLE);

        let titles = [
            TEST_DOCUMENT_TITLE,
            RECEIPT_DOCUMENT_TITLE,
            KITCHEN_DOCUMENT_TITLE,
            REPORT_DOCUMENT_TITLE,
        ];
        for (i, a) in titles.iter().enumerate() {
            for b in titles.iter().skip(i + 1) {
                assert_ne!(a, b, "two documents share a queue title");
            }
        }
    }

    #[test]
    fn a_shift_report_prints_as_one_document() {
        // ONE job for the whole shift, not one per order - the property that
        // makes this a report rather than a stack of receipts.
        let doc = super::super::report::ReportDoc {
            title: "END OF SHIFT REPORT".into(),
            lines: (0..80)
                .map(|i| super::super::report::ReportLine {
                    label: format!("Item {i}"),
                    value: Some("1.00 USD".into()),
                    kind: super::super::report::ReportLineKind::Body,
                })
                .collect(),
            cut_clearance: false,
        };
        let steps = Rc::new(RefCell::new(Vec::new()));
        let s = Rc::clone(&steps);
        let result = print_report(
            &catalogue(&["P"]),
            || MockDevice { fail_at: FailAt::Never, steps: Rc::clone(&s), next_job: 41 },
            "P",
            PaperWidth::Mm80,
            1,
            &doc,
        );
        assert!(result.unwrap().accepted);
        let recorded = steps.borrow().clone();
        assert_eq!(recorded.iter().filter(|s| matches!(s, Step::StartDoc(_))).count(), 1);
        assert_eq!(recorded.iter().filter(|s| matches!(s, Step::Draw(_))).count(), 1);
    }

    #[test]
    fn an_invalid_report_never_opens_a_device() {
        let doc = super::super::report::ReportDoc { title: "R".into(), lines: vec![], cut_clearance: false };
        let steps = Rc::new(RefCell::new(Vec::new()));
        let s = Rc::clone(&steps);
        let result = print_report(
            &catalogue(&["P"]),
            || MockDevice { fail_at: FailAt::Never, steps: Rc::clone(&s), next_job: 42 },
            "P",
            PaperWidth::Mm80,
            1,
            &doc,
        );
        assert!(matches!(result, Err(PrintError::InvalidReceipt { .. })));
        assert!(steps.borrow().is_empty());
    }

    #[test]
    fn a_queue_title_carries_no_order_or_customer_data() {
        // Queue titles outlive the job and are visible to anyone at the printer.
        for title in [TEST_DOCUMENT_TITLE, RECEIPT_DOCUMENT_TITLE, KITCHEN_DOCUMENT_TITLE, REPORT_DOCUMENT_TITLE] {
            assert!(!title.chars().any(|c| c.is_ascii_digit()), "{title:?} carries a number");
            assert!(title.starts_with("Breadee "), "{title:?} should identify the app");
        }
    }
}
