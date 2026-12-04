"""Render admin-registered XLSX templates and read editable cells from price files."""
import json
import re
import sys
import zipfile
from copy import copy
from decimal import Decimal
from pathlib import Path

from openpyxl import load_workbook
from openpyxl.drawing.image import Image
from openpyxl.utils.cell import column_index_from_string, coordinate_from_string, get_column_letter
from openpyxl.worksheet.cell_range import CellRange

PRICE_FIELDS = {"unitPrice", "currency", "taxRate", "taxBasis", "notes"}
NUMERIC_FIELDS = {"quantity", "unitPrice", "taxRate", "net", "tax", "gross", "totalNet", "totalTax", "totalGross"}
MONEY_FIELDS = {"net", "tax", "gross", "totalNet", "totalTax", "totalGross"}
TAX_LABELS = {"exclusive": "未税", "inclusive": "含税"}
META = "_MateClaw"


def checked_zip(path):
    with zipfile.ZipFile(path) as archive:
        entries = archive.infolist()
        if (len(entries) > 750 or sum(item.file_size for item in entries) > 40_000_000
                or any(item.file_size > 8_000_000 for item in entries)
                or any("vbaProject" in item.filename or item.filename.startswith("xl/externalLinks/") for item in entries)):
            raise ValueError("Unsupported workbook")


def cell_value(cell, value, numeric=False):
    cell.value = (float(Decimal(value)) if numeric else str(value)) if value not in (None, "") else None
    # Source descriptions are plain text even if they begin with '='.
    if isinstance(cell.value, str):
        cell.data_type = "s"


def shifted(address, row, offset):
    column, number = coordinate_from_string(address)
    return f"{column}{number + offset if number > row else number}"


def render(data, path):
    spec = data["template"]
    template_path = Path(spec["file"])
    checked_zip(template_path)
    book = load_workbook(template_path, keep_links=False)
    if len(book.worksheets) != 1 or book.active.sheet_state != "visible":
        raise ValueError("Use a clean template with a single visible worksheet")
    sheet = book.active
    row = spec["row"]
    lines = data["lines"]
    offset = len(lines) - 1
    max_column = sheet.max_column
    if max_column > 48 or sheet.max_row > 250 or row > sheet.max_row:
        raise ValueError("Invalid template dimensions")
    if any(cell.data_type == "f" for cells in sheet.iter_rows() for cell in cells):
        raise ValueError("Use literal placeholders. The service calculates all amounts")
    prototype = [sheet.cell(row, col) for col in range(1, max_column + 1)]
    if offset:
        merged = [CellRange(str(region)) for region in sheet.merged_cells.ranges]
        for region in merged:
            if region.min_row <= row <= region.max_row:
                raise ValueError("The repeatable material row must be unmerged")
            if region.min_row > row:
                sheet.unmerge_cells(str(region))
        for number, dimension in sorted(list(sheet.row_dimensions.items()), reverse=True):
            if number > row:
                new_dimension = copy(dimension)
                new_dimension.index = number + offset
                sheet.row_dimensions[number + offset] = new_dimension
                del sheet.row_dimensions[number]
        for image in sheet._images:
            anchor = image.anchor
            if hasattr(anchor, "_from") and anchor._from.row >= row:
                anchor._from.row += offset
                if hasattr(anchor, "to"):
                    anchor.to.row += offset
        sheet.insert_rows(row + 1, offset)
        for region in merged:
            if region.min_row > row:
                region.shift(row_shift=offset)
                sheet.merge_cells(str(region))
        for number in range(row + 1, row + offset + 1):
            sheet.row_dimensions[number].height = sheet.row_dimensions[row].height
            for col, original in enumerate(prototype, 1):
                cell = sheet.cell(number, col)
                cell._style = copy(original._style)
                if original.value is not None:
                    cell_value(cell, original.value)

    for name, address in spec["fields"].items():
        target = sheet[shifted(address, row, offset)]
        cell_value(target, data["fields"].get(name), name in NUMERIC_FIELDS)
        if name in MONEY_FIELDS:
            target.number_format = '#,##0.00'
    for index, line in enumerate(lines, row):
        for name, column in spec["columns"].items():
            cell = sheet[f"{column}{index}"]
            value = line.get(name)
            if name == "taxBasis":
                value = TAX_LABELS.get(value, value)
            cell_value(cell, value, name in NUMERIC_FIELDS)
            if name in MONEY_FIELDS:
                cell.number_format = '#,##0.00'
            elif name == "taxRate":
                cell.number_format = '0.00##"%"'
            elif name in ("unitPrice", "quantity"):
                cell.number_format = '0.######'

    if "seal" in spec:
        stamp = spec["seal"]
        image = Image(stamp["file"])
        image.width, image.height = stamp["width"], stamp["height"]
        sheet.add_image(image, shifted(stamp["cell"], row, offset))
    if "print" in spec:
        config = spec["print"]
        sheet.print_area = f'{config["start"]}:{shifted(config["end"], row, offset)}'
        if "repeat" in config:
            sheet.print_title_rows = config["repeat"]
        sheet.page_setup.paperSize = sheet.PAPERSIZE_LETTER
        sheet.page_setup.orientation = "portrait"
        sheet.sheet_properties.pageSetUpPr.fitToPage = True
        sheet.page_setup.fitToWidth = 1
        sheet.page_setup.fitToHeight = 0

    if data.get("manifest"):
        meta = book.create_sheet(META)
        meta.sheet_state = "veryHidden"
        cell_value(meta["A1"], data["manifest"])
        meta["A2"] = sheet.title
    book.save(path)


def read_prices(data, path):
    checked_zip(path)
    book = load_workbook(path, read_only=True, data_only=False, keep_links=False)
    spec = data["template"]
    if len(book.sheetnames) != 2 or META not in book or book[META]["A1"].value != data["manifest"]:
        raise ValueError("The attachment does not match the active case, revision or user")
    sheet_name = book[META]["A2"].value
    if sheet_name not in book or sheet_name == META:
        raise ValueError("Invalid price worksheet")
    sheet = book[sheet_name]
    columns = spec["columns"]
    row = spec["row"]
    if sheet.max_row > 750 or sheet.max_column > 48:
        raise ValueError("Invalid sheet dimensions")
    mapped = {key: column_index_from_string(col) - 1 for key, col in columns.items()}
    entries = []
    for template_row, cells in zip(data["lines"], sheet.iter_rows(min_row=row, max_row=row + len(data["lines"]) - 1,
                                                                 max_col=max(mapped.values()) + 1), strict=True):
        editable = {}
        for key, col in mapped.items():
            cell = cells[col]
            if cell.data_type == "f":
                raise ValueError("Formula in a mapped cell")
            value = cell.value
            if key in PRICE_FIELDS:
                if key in ("unitPrice", "taxRate") and type(value) in (int, float):
                    value = format(Decimal(str(value)), "f")
                if value is not None and not isinstance(value, str):
                    raise ValueError("Invalid price cell")
                if key == "taxBasis":
                    value = {label: basis for basis, label in TAX_LABELS.items()}.get(value, value)
                editable[key] = value or ""
            elif key == "quantity":
                if type(value) not in (int, float, str) or Decimal(str(value)) != Decimal(template_row[key]):
                    raise ValueError("Quantity was changed")
            elif str(value or "") != str(template_row.get(key) or ""):
                raise ValueError("A read-only cell was changed")
        if not editable.get("unitPrice"):
            continue
        entries.append({"line": template_row["line"], **editable})
    # Extra rows must not contain new line identifiers in the input table.
    line_col = get_column_letter(mapped["line"] + 1)
    if sheet[f"{line_col}{row + len(data['lines'])}"].value and spec.get("plainPriceTable", False):
        raise ValueError("Unexpected material rows")
    print(json.dumps(entries, ensure_ascii=False))


def main():
    action, input_path, excel_path = sys.argv[1:]
    data = json.loads(Path(input_path).read_text(encoding="utf-8"))
    if action == "render":
        render(data, excel_path)
    elif action == "read":
        read_prices(data, excel_path)
    else:
        raise ValueError("Unknown workbook operation")


if __name__ == "__main__":
    main()
