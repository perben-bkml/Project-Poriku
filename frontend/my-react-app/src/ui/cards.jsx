import PropTypes from "prop-types";
import { TableKelola } from "./tables"

export function RealisasiCircle({percent, size = 190, stroke = 18}) {
    const percentage = Number.isFinite(percent) ? percent : 0;
    const value = Math.min(Math.max(percentage, 0), 100);
    const radius = (size - stroke) / 2;
    const circumference = 2 * Math.PI * radius;

    return (
        <svg width={size} height={size} role="img" aria-label={`Realisasi ${percentage.toFixed(2)} persen`}>
            <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="var(--theme-border, #E4E9F2)" strokeWidth={stroke}/>
            <circle cx={size / 2} cy={size / 2} r={radius} fill="none" strokeWidth={stroke} strokeLinecap="round"
                    stroke={percentage > 100 ? "var(--theme-ink-bd1404, #BD1404)" : "var(--theme-ink-00449c, #00449C)"}
                    strokeDasharray={circumference}
                    strokeDashoffset={circumference * (1 - value / 100)}
                    transform={`rotate(-90 ${size / 2} ${size / 2})`}
                    style={{transition: 'stroke-dashoffset 0.4s ease-in-out'}}/>
            <text x="50%" y="47%" textAnchor="middle" dominantBaseline="middle"
                  fontSize="1.7rem" fontWeight="600" fill="var(--theme-ink-00204a, #00204A)">
                {percentage.toFixed(2)}%
            </text>
            <text x="50%" y="63%" textAnchor="middle" dominantBaseline="middle"
                  fontSize="0.85rem" fill="var(--theme-ink-00449c, #00449C)">Realisasi</text>
        </svg>
    );
}

RealisasiCircle.propTypes = {
    percent: PropTypes.number,
    size: PropTypes.number,
    stroke: PropTypes.number,
};


export function Card({title, content, onClick, pressed, highlighted = pressed}) {
    if (onClick) {
        return (
            <button type="button" className={`bg-card card card-button${highlighted ? " card-button-selected" : ""}`}
                onClick={onClick} aria-pressed={pressed}>
                <span className="card-title">{title}</span>
                <span className="card-content">{content}</span>
            </button>
        );
    }
    return (
        <div className="bg-card card">
            <h2 className="card-title">{title}</h2>
            <div className="card-content">
                <h2>{content}</h2>
            </div>
        </div>
    )
}

Card.propTypes = {
    title: PropTypes.string,
    content: PropTypes.node,
    onClick: PropTypes.func,
    pressed: PropTypes.bool,
    highlighted: PropTypes.bool,
};

export function WideTableCard(props) {
    const title = props.title;

    return (
        <div className="bg-card wide-card">
            <div className="wide-card-head">
                <h2 className="wide-card-title">{title}</h2>
                {props.actions}
            </div>
            {props.toolbar}
            {props.emptyContent ?? (
                <div className="wide-card-content">
                    <TableKelola key={props.tableKey} type="kelola" zoomId={props.zoomId}
                        pageResetKey={props.pageResetKey}
                        feature={props.feature !== undefined ? props.feature : (title === "Sudah Verifikasi" ? "SudahVerif" : undefined)}
                        aksiLabel={props.aksiLabel} aksiTarget={props.aksiTarget} loading={props.loading}
                        header={props.tableHead} content={props.tableContent} fullContent={props.fullContent}
                        sortTypes={props.sortTypes}
                        rowSelection={props.rowSelection}
                        changeComponent={props.changeComponent}/>
                </div>
            )}
        </div>
    )
}

WideTableCard.propTypes = {
    title: PropTypes.string,
    actions: PropTypes.node,
    toolbar: PropTypes.node,
    tableKey: PropTypes.string,
    pageResetKey: PropTypes.string,
    emptyContent: PropTypes.node,
    feature: PropTypes.string,
    aksiLabel: PropTypes.string,
    aksiTarget: PropTypes.string,
    loading: PropTypes.bool,
    zoomId: PropTypes.string,
    tableHead: PropTypes.array,
    tableContent: PropTypes.array,
    sortTypes: PropTypes.arrayOf(PropTypes.oneOf(["date", "number", "text"])),
    rowSelection: PropTypes.shape({
        ids: PropTypes.instanceOf(Set).isRequired,
        onChange: PropTypes.func.isRequired,
        disabled: PropTypes.bool,
        allChecked: PropTypes.bool,
        partlyChecked: PropTypes.bool,
        onChangeAll: PropTypes.func,
    }),
    fullContent: PropTypes.array,
    changeComponent: PropTypes.func,
};
